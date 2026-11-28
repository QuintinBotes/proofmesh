"""Measure the pinned Go caller questions against source-reviewed compiler occurrences."""

from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

HERE = Path(__file__).resolve().parent


def positions(span):
    """Start and exclusive end positions in compact or typed SCIP ranges."""
    if isinstance(span, list):
        return (span[0], span[1]), (span[-2] if len(span) == 4 else span[0], span[-1])
    data, = span.values()
    line = data.get("line", 0)
    return ((data.get("start_line", line), data.get("start_character", 0)),
            (data.get("end_line", line), data.get("end_character", 0)))


def truth(rows, tracked, questions, review):
    docs = {r[1] for r in rows}
    scope = {"compiler_documents": len(docs), "tracked_documents": len(docs & tracked),
             "outside_documents": sorted(docs - tracked), "outside_facts": sum(r[1] not in tracked for r in rows),
             "unindexed_go_files": sorted(p for p in tracked - docs if p.endswith(".go"))}
    sites = [r for r in rows if r[0] == "site" and r[1] in tracked]
    # scip-go kinds Function (17) and Method (26). Local variable definitions have their own ranges.
    functions = {(r[1], r[2]) for r in rows if r[0] == "symbol" and r[3] in (17, 26)}
    owners = defaultdict(list)
    for _, path, _, symbol, roles, span, enclosing in sites:
        if roles & 1 and enclosing and (path, symbol) in functions:
            first, last = positions(enclosing)
            owners[path].append((first, last, positions(span)[0][0] + 1))

    result = {}
    for question, target in questions.items():
        reviewed = Counter((g["path"], g["caller_line"], g["path"], line)
                           for g in review[question] for line in g["call_lines"])
        compiled = Counter()
        for _, path, _, symbol, roles, span, _ in sites:
            if symbol != target["symbol"] or roles & 1:
                continue
            start, end = positions(span)
            line = start[0]
            enclosing = [decl for first, last, decl in owners[path] if first <= start and end <= last]
            if len(enclosing) != 1:
                raise ValueError(f"{question}: expected one compiler function around {path}:{line + 1}")
            compiled[path, enclosing[0], path, line + 1] += 1
        # These two targets were exhaustively reviewed for direct invocation. A function-value
        # reference must never silently enter the benchmark as a call after a corpus change.
        if not compiled or compiled != reviewed:
            raise ValueError(f"{question}: compiler/review disagreement, unconfirmed {compiled - reviewed}, missing {reviewed - compiled}")
        result[question] = compiled
    return scope, docs & tracked, result


def compare(expected, actual):
    hits = sum((expected & actual).values())
    reported = sum(actual.values())
    total = sum(expected.values())
    return {"hits": hits, "expected": total, "reported": reported,
            "precision": hits / reported if reported else None, "recall": hits / total,
            "missing": sorted((expected - actual).elements()), "extra": sorted((actual - expected).elements())}


def grade(expected, answer, documents, tier):
    sites = Counter()
    cited = outside = 0
    basis = Counter()
    expected_origin = "syntax" if tier == "syntax" else "semantic_resolver"
    expected_basis = "inferred" if tier == "syntax" else "observed"
    for row in answer["rows"]:
        other, site = row["other"], row["site"]
        if site["path"] not in documents:
            outside += 1
            continue
        if (row["origin"], row["basis"]) != (expected_origin, expected_basis):
            raise ValueError(f"{tier}: unexpected relationship origin or basis at {site}")
        basis[row["basis"]] += 1
        cited += bool(site.get("path") and site.get("start_line"))
        sites[other.get("path", ""), other.get("start_line", 0), site["path"], site["start_line"]] += 1
    return {"callers": compare(Counter({p[:2]: 1 for p in expected}), Counter({p[:2]: 1 for p in sites})),
            "sites": compare(expected, sites), "cited_rows": cited, "outside_rows": outside, "basis": dict(basis),
            "answer_bytes": answer["bytes"], "answer_ms": answer["ms"], "snapshot": answer["snapshot"]}


def index(repo, env):
    start = time.monotonic()
    with subprocess.Popen([HERE / "pm", "index", repo], env=env, stdout=sys.stderr) as child:
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, child.args)
    return {"seconds": time.monotonic() - start, "peak_rss_bytes": usage.ru_maxrss * (1 if sys.platform == "darwin" else 1024)}


def markdown(report):
    lines = ["# Go caller benchmark", "", f"Cobra `{report['commit']}` with scip-go {report['indexer_version']}.",
             "", "| Tier | Question | Callers hit / returned / expected | Caller precision | Caller recall | Sites hit / returned / expected | Cited rows | Answer bytes |",
             "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |"]
    def counts(score):
        return f"{score['hits']} / {score['reported']} / {score['expected']}"
    for tier, result in report["tiers"].items():
        for q, row in result["questions"].items():
            c = row["callers"]
            p = "n/a" if c["precision"] is None else f"{c['precision']:.1%}"
            lines.append(f"| {tier} | {q} | {counts(c)} | {p} | {c['recall']:.1%} | {counts(row['sites'])} | {row['cited_rows']} | {row['answer_bytes']} |")
    lines += ["", "| Tier | Index seconds | Peak process RSS (MiB) |", "| --- | ---: | ---: |"]
    for tier, result in report["tiers"].items():
        lines.append(f"| {tier} | {result['seconds']:.3f} | {result['peak_rss_bytes'] / 2**20:.1f} |")
    lines += ["", "Source review agreement (compiler call site and enclosing declaration):"]
    for q, n in report["review_agreement"].items():
        lines.append(f"- {q}: {n} of {n} sites.")
    return "\n".join(lines) + "\n"


def score(go, cache, output, produce):
    review = json.loads((HERE / "reviewed/go.json").read_text())
    if review["commit"] != go["commit"]:
        raise ValueError("The source review belongs to a different revision.")
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output) as tmp:
        work = Path(tmp)
        facts, scip = work / "facts.jsonl", work / "index.scip"
        produce(cache, facts, scip)
        repo = work / "repo"
        subprocess.run(["git", "clone", "--quiet", "--no-hardlinks", cache / "src", repo], check=True)
        paths = subprocess.check_output(["git", "-C", repo, "ls-files", "-z"]).decode().rstrip("\0").split("\0")
        scope, documents, expected = truth([json.loads(line) for line in facts.read_text().splitlines()], set(paths), go["questions"], review["questions"])
        report = {"commit": go["commit"], "proofmesh_commit": subprocess.check_output(["git", "-C", HERE, "rev-parse", "HEAD"], text=True).strip(),
                  "indexer_version": go["tools"]["scip-go"]["version"], "facts_sha256": hashlib.sha256(facts.read_bytes()).hexdigest(),
                  "scope": scope, "review_agreement": {q: sum(rows.values()) for q, rows in expected.items()}, "tiers": {}}
        for tier in ("syntax", "SCIP fidelity"):
            data = work / ("syntax" if tier == "syntax" else "scip")
            env = dict(os.environ, PM_DATA_DIR=str(data), PROOFMESH_HOST_MEMORY_MB="512", PROOFMESH_ADAPTER_MEMORY_MB="256")
            def cli(*args):
                subprocess.run([HERE / "pm", *args], check=True, env=env, stdout=sys.stderr)
            cli("init")
            cli("repo", "add", repo)
            if tier == "SCIP fidelity":
                cli("scip", "add", repo, scip)
            build = index(repo, env)
            answers = json.loads(subprocess.check_output(["node", HERE / "go-callers.mjs", data, repo, data.name], env=env))
            report["tiers"][tier] = {**build, "questions": {q: grade(rows, answers[q], documents, tier) for q, rows in expected.items()}}
        for name, content in [("results.json", json.dumps(report, indent=2) + "\n"), ("results.md", markdown(report))]:
            (work / name).write_text(content)
            os.replace(work / name, output / name)
