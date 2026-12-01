"""Measure ProofMesh through MCP against compiler (SCIP) truth for the pinned corpora of issue #9: callers (Q1 to Q3),
implementers (Q4), importers (Q5), dependents (Q6), callers to 3 hops (Q7), call path (Q8), type users (Q9), entry
points (Q12) and tests that reach a symbol (Qt)."""

from collections import Counter, defaultdict
import bisect
from contextlib import closing
import csv
import hashlib
import json
import os
from pathlib import Path
import posixpath
import random
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # runpy does not, and the scorer's tests load this file by path
from scip_truth import CALLABLE, Facts, derive, positions  # noqa: E402
SAMPLE = 30  # rows per language handed to the owner for a spot check
SEED = 9


def truth(rows, tracked, questions, review, read_line=lambda path, line: "", suffix=".go", profile=None):
    facts = Facts(rows, tracked, read_line, profile)
    docs = {r[1] for r in rows}
    scope = {"compiler_documents": len(docs), "tracked_documents": len(docs & tracked),
             "outside_documents": sorted(docs - tracked), "outside_facts": sum(r[1] not in tracked for r in rows),
             "unindexed_files": sorted(p for p in tracked - docs if p.endswith(suffix)),
             "references_outside_any_callable": facts.unattributed}
    result = {}
    for question, target in questions.items():
        if "na" in target or "unmeasured" in target:
            continue
        result[question] = derive(facts, target)
        if question in review:
            # These targets were exhaustively reviewed for direct invocation. A function-value
            # reference must never silently enter the benchmark as a call after a corpus change.
            reviewed = Counter((g["path"], g["caller_line"], g["path"], line) for g in review[question] for line in g["call_lines"])
            compiled = result[question]["sites"]
            if not compiled or compiled != reviewed:
                raise ValueError(f"{question}: compiler/review disagreement, unconfirmed {compiled - reviewed}, missing {reviewed - compiled}")
    return scope, docs & tracked, result, facts


def compare(expected, actual):
    hits = sum((expected & actual).values())
    reported = sum(actual.values())
    total = sum(expected.values())
    return {"hits": hits, "expected": total, "reported": reported,
            "precision": hits / reported if reported else None, "recall": hits / total if total else None,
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


def declared(facts, row):
    """A symbol row (path, start and end line) as the compiler's declaration: the first one inside its span."""
    if facts.profile.get("reopened"):
        # A Ruby class is reopened in other files; a row at any of its reopenings names the one class, whose declaration is its first.
        found = sorted((line, symbol) for symbol, v in facts.def_sites.items() for p, line in v if p == row["path"] and row["start_line"] <= line <= row["end_line"])
        return facts.defs[found[0][1]] if found else (row["path"], row["start_line"])
    sites = (d for v in facts.def_sites.values() for d in v) if facts.profile.get("declarations") == "all" else facts.defs.values()
    lines = sorted(line for path, line in sites if path == row["path"] and row["start_line"] <= line <= row["end_line"])
    return row["path"], lines[0] if lines else row["start_line"]


def grade_class(cls, expected, answer, facts, documents, tier, home=None):
    """Score one answer. Items are files, or declarations as (path, line). `home` is the file declaring the target."""
    if cls == "callers":
        for row in answer["rows"]:
            row["other"]["start_line"] = declared(facts, row["other"])[1]
        return grade(expected["sites"], answer, documents, tier)
    base = {"answer_bytes": answer["bytes"], "answer_ms": answer["ms"], "snapshot": answer["snapshot"]}
    if cls == "path":
        hops = [declared(facts, r) for r in answer["rows"]]
        edges = set(expected["edges"])
        valid = len(hops) > 1 and all(pair in edges for pair in zip(hops, hops[1:]))
        return {**base, "found": bool(hops), "valid": valid, "hops": len(hops) - 1 if hops else None, "shortest": expected["shortest"]}
    symbolic = cls in ("implementers", "callers3", "tests")
    # A file the compiler wrote no document for is outside what it can judge, unless the truth itself lists it (scip-php indexes no document for tests/bootstrap.php, and the truth reads its `use` lines from source).
    rows = [r for r in answer["rows"] if r["path"] in documents or (not symbolic and r["path"] in expected["items"])]
    outside = len(answer["rows"]) - len(rows)
    if cls == "type_users":
        # The truth lists the files that use a type other than the one declaring it, and from a compiler's index only observed uses: a doc-comment link is no use of it.
        rows = [r for r in rows if r["path"] != home and (tier == "syntax" or r.get("basis") in (None, "observed"))]
    got = Counter(declared(facts, r) if symbolic else r["path"] for r in rows)
    got = Counter({k: 1 for k in got})
    return {**compare(Counter(expected["items"]), got), **base, "outside_rows": outside,
            "basis": dict(Counter(r["basis"] for r in rows if "basis" in r))}


def index(repo, env):
    start = time.monotonic()
    with subprocess.Popen([HERE / "pm", "index", repo], env=env, stdout=sys.stderr) as child:
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, child.args)
    return {"seconds": time.monotonic() - start, "peak_rss_bytes": usage.ru_maxrss * (1 if sys.platform == "darwin" else 1024)}


SYMBOL_KINDS = {"function", "method", "constructor"}  # what the syntax tier names that a compiler also declares as callable


def cross_module(edges, visibility="import"):
    """The [path, line, target] of each call, reference, inheritance or implementation that crosses modules without a declared dependency.
    A module is a directory and a dependency is the source file importing a file of the target's module, which is all a language that
    needs an import for every cross-directory use (Go, Python) allows. `visibility` says what else the language declares: `transitive`
    (C `#include` and Ruby `require` load what the imported file loads, so a file reaches every file its imports reach) and `project`
    (Java, Rust, PHP and C# share names inside one build project, a Maven module, crate, Composer package or project, with no import,
    so the module is the project the build graph put the file in, and a dependency between two is a `depends_on` the build declares)."""
    target = lambda e: {k.split("#")[0] for k in json.loads(e["candidate_keys"] or "[]")} or ({e["target"].split(":", 1)[1].split("#")[0]} if e["target"].startswith(("symbol:", "file:")) else set())
    imported = defaultdict(set)
    project, built = {}, defaultdict(set)
    for e in edges:
        if e["type"] == "imports":
            imported[e["path"]] |= target(e)
        elif e["type"] == "contains" and e["source"].endswith("#project") and e["target"].startswith("symbol:"):
            project[e["target"].split(":", 1)[1].split("#")[0]] = e["source"]
        elif e["type"] == "depends_on" and e["source"].endswith("#project") and e["target"].endswith("#project"):
            built[e["source"]].add(e["target"])
    module = (lambda f: project.get(f) or posixpath.dirname(f)) if visibility == "project" else posixpath.dirname

    def declared(a):
        """The modules a file may use: those of the files it imports (and they import, when transitive), and the projects its project depends on."""
        seen, queue = set(), list(imported[a])
        while queue:
            f = queue.pop()
            if f not in seen:
                seen.add(f)
                if visibility == "transitive":
                    queue.extend(imported[f])
        deps = {module(f) for f in seen}
        if visibility == "project" and a in project:
            queue = list(built[project[a]])
            while queue:
                p = queue.pop()
                if p not in deps:
                    deps.add(p)
                    queue.extend(built[p])
        return deps
    reach, crossing = {}, []
    for e in edges:
        if e["type"] not in ("calls", "references", "inherits", "implements"):
            continue
        for b in target(e):
            a = e["path"]
            if b != a and module(b) != module(a) and module(b) not in reach.setdefault(a, declared(a)):
                crossing.append([a, int(e["line"]), b])
    return crossing


def declarations(facts):
    """Every place the compiler declares a callable: each definition occurrence, not each symbol's first. A producer gives one symbol to several
    definitions (`def magic` in many RSpec blocks, a trait method in several `impl` blocks), and each of them is a declaration a syntax tier can find."""
    return {(path, positions(span)[0][0] + 1) for _, path, _, symbol, roles, span, _ in facts.sites if roles & 1 and facts.kind.get(symbol) in CALLABLE}


def symbol_scope(rows, source, facts, documents):
    """The syntax tier's callable symbols as (path, line) of the compiler's declaration, and what was left out of the comparison.
    A row is (path, name, start_line, end_line, start_byte, end_byte), `source(path)` the file's bytes. The compiler declares a callable at
    its name, and a symbol's span also holds the annotations and modifiers before it, so the symbol is matched to the first declaration inside its span.
    Four things the tier names are no callable a compiler defines, so they are not scored as false symbols: a named example block (`it "does x" do`,
    whose name is no identifier) that the compiler does not declare (Sorbet makes a Minitest spec's `it` a method, not an RSpec example), a declaration with no body (a C prototype: `;` follows it), a `macro_rules!` item, and code the compiler never
    analysed (a `#if`, `#[cfg]` or feature branch that the build leaves out): the index holds no occurrence of any symbol inside its span."""
    got, left = set(), Counter()
    lines = defaultdict(list)  # path -> lines of the callables the compiler declares
    for path, line in declarations(facts):
        lines[path].append(line)
    occurrences = defaultdict(list)  # path -> lines the index has an occurrence on
    for _, path, _, _, _, span, _ in facts.sites:
        occurrences[path].append(positions(span)[0][0] + 1)
    for n in occurrences.values():
        n.sort()
    for path, name, first, last, start, end in rows:
        if path not in documents:
            continue
        text = source(path)
        at = bisect.bisect_left(occurrences[path], first)
        if any(c.isspace() for c in name) and not any(first <= n <= last for n in lines[path]):
            left["named_examples"] += 1
        elif at == len(occurrences[path]) or occurrences[path][at] > last:
            left["not_compiled"] += 1
        elif text[end:end + 64].lstrip()[:1] == b";":
            left["declarations_without_body"] += 1
        elif text[start:start + 12] == b"macro_rules!":
            left["macro_rules"] += 1
        else:
            got.add((path, min((n for n in lines[path] if first <= n <= last), default=first)))
    return got, dict(left)


def syntax_structure(repo, env, facts, documents, visibility="import"):
    """The syntax tier's symbol recall and precision against the compiler's callables (`symbol_scope`), and its edges across modules (`cross_module`)."""
    with TemporaryDirectory() as tmp:
        subprocess.run([HERE / "pm", "export", repo, "--format", "csv", "--out", str(Path(tmp) / "x")], check=True, env=env, stdout=sys.stderr)
        edges = list(csv.DictReader(open(Path(tmp) / "x" / "edges.csv", newline="")))
    snapshot = max(Path(env["PM_DATA_DIR"], "snapshots").glob("*.db"), key=lambda f: f.stat().st_mtime)
    with closing(sqlite3.connect(f"file:{snapshot}?mode=ro", uri=True)) as db:
        rows = db.execute("select f.path, s.name, s.start_line, s.end_line, s.start_byte, s.end_byte from symbol s join file f on f.id = s.file_id "
                          f"where s.kind in ({','.join('?' * len(SYMBOL_KINDS))})", sorted(SYMBOL_KINDS)).fetchall()
    files = {}

    def source(path):
        if path not in files:
            files[path] = (Path(repo) / path).read_bytes()
        return files[path]
    got, left_out = symbol_scope(rows, source, facts, documents)
    want = {d for d in declarations(facts) if d[0] in documents}
    hits = len(got & want)
    crossing = cross_module(edges, visibility)
    return {"symbols": {"hits": hits, "reported": len(got), "expected": len(want), "precision": hits / len(got) if got else None, "recall": hits / len(want) if want else None,
                        "missing": sorted(want - got)[:20], "extra": sorted(got - want)[:20], "not_scored": left_out},
            "cross_module_edges": len(crossing), "cross_module_examples": sorted(crossing)[:20]}


def pct(x):
    return "n/a" if x is None else f"{x:.1%}"


def markdown(report):
    lines = [f"# {report['language']} graph benchmark", "",
             f"{report['repository']} at `{report['commit']}`. Truth: {report['truth']['tool']} {report['truth']['version']}, image `{report['truth']['image']}`, facts SHA-256 `{report['facts_sha256']}`.",
             "", "| Tier | Question | Class | Hit / returned / expected | Precision | Recall |", "| --- | --- | --- | ---: | ---: | ---: |"]
    for tier, result in report["tiers"].items():
        for q, row in result["questions"].items():
            cls = report["classes"][q]
            if cls == "path":
                lines.append(f"| {tier} | {q} | path | {'valid' if row['valid'] else 'not valid'}, {row['hops']} hops (shortest {row['shortest']}) | | |")
                continue
            s = row["callers"] if cls == "callers" else row
            lines.append(f"| {tier} | {q} | {cls} | {s['hits']} / {s['reported']} / {s['expected']} | {pct(s['precision'])} | {pct(s['recall'])} |")
    lines += ["", "Each class over all its questions (distinct callers for the caller classes):", "", "| Tier | Class | Hit / returned / expected | Precision | Recall |", "| --- | --- | ---: | ---: | ---: |"]
    for tier, total in report["by_class"].items():
        for cls, s in total.items():
            lines.append(f"| {tier} | {cls} | {s['hits']} / {s['reported']} / {s['expected']} | {pct(s['precision'])} | {pct(s['recall'])} |")
    lines += ["", "Callers rows count distinct callers; their call sites:", "", "| Tier | Question | Sites hit / returned / expected | Precision | Recall |", "| --- | --- | ---: | ---: | ---: |"]
    for tier, result in report["tiers"].items():
        for q, row in result["questions"].items():
            if report["classes"][q] == "callers":
                s = row["sites"]
                lines.append(f"| {tier} | {q} | {s['hits']} / {s['reported']} / {s['expected']} | {pct(s['precision'])} | {pct(s['recall'])} |")
    lines += ["", "Call sites the compiler truth and the syntax answer both hold, and how many the SCIP answer keeps: " + ", ".join(
        f"{q} {a['kept_by_scip']} of {a['agreed_sites']}" for q, a in report["agreed_fidelity"].items()), ""]
    lines += ["", "| Tier | Index seconds | Peak process RSS (MiB) |", "| --- | ---: | ---: |"]
    for tier, result in report["tiers"].items():
        lines.append(f"| {tier} | {result['seconds']:.3f} | {result['peak_rss_bytes'] / 2**20:.1f} |")
    lines += ["", "Not asked: " + "; ".join(f"{q} ({why})" for q, why in {**report["not_applicable"], **report["unmeasured"]}.items()) if report["not_applicable"] or report["unmeasured"] else "", "",
              "Source review agreement (compiler call site and enclosing declaration):"]
    lines += [f"- {q}: {n} of {n} sites." for q, n in report["review_agreement"].items()] or ["- none: the truth is compiler output, spot-checked from `reviewed/<language>-sample.json`."]
    return "\n".join(lines) + "\n"


def summary(report):
    """What pnpm check:languages reads: each question's scores per tier, kept small enough to commit as results/<language>.json."""
    keys = ("hits", "reported", "expected", "precision", "recall")
    tiers = {}
    for tier, result in report["tiers"].items():
        questions = {}
        for q, row in result["questions"].items():
            cls = report["classes"][q]
            questions[q] = ({k: row[k] for k in ("found", "valid", "hops", "shortest")} if cls == "path"
                            else {k: (row["callers"] if cls == "callers" else row)[k] for k in keys}) | {"class": cls}
        tiers[tier] = {"questions": questions} | ({k: result[k] for k in ("symbols", "cross_module_edges") if k in result} if tier == "syntax" else {})
    return {"language": report["language"], "repository": report["repository"], "commit": report["commit"], "truth": report["truth"],
            "facts_sha256": report["facts_sha256"], "not_applicable": report["not_applicable"], "unmeasured": report["unmeasured"], "tiers": tiers}


def sample(expected, read_line, questions):
    """A seeded random sample of truth rows, each with its source line, for the owner to spot-check."""
    pool = []
    for q, e in expected.items():
        if "sites" in e:
            pool += [(q, "call", *site) for site in e["sites"]]
        elif "items" in e:
            pool += [(q, "item", *(i if isinstance(i, tuple) else (i,))) for i in e["items"]]
    pool.sort()
    rows = []
    for q, kind, *where in random.Random(SEED).sample(pool, min(SAMPLE, len(pool))):
        site = where[2:] if kind == "call" else where[:2]
        rows.append({"question": q, "target": questions[q].get("symbol") or questions[q].get("path") or questions[q].get("prefix"), "row": where, "source": read_line(*site).strip() if len(site) == 2 else None, "agree": None})
    return rows


def score(cfg, cache, output, produce, language):
    review = json.loads((HERE / f"reviewed/{language}.json").read_text()) if (HERE / f"reviewed/{language}.json").exists() else {"commit": cfg["commit"], "questions": {}}
    if review["commit"] != cfg["commit"]:
        raise ValueError("The source review belongs to a different revision.")
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output) as tmp:
        work = Path(tmp)
        facts, scip = work / "facts.jsonl", work / "index.scip"
        produce(cache, facts, scip)
        repo = work / "repo"
        subprocess.run(["git", "clone", "--quiet", "--no-hardlinks", cache / "src", repo], check=True)
        paths = subprocess.check_output(["git", "-C", repo, "ls-files", "-z"]).decode().rstrip("\0").split("\0")
        lines = {}

        def read_line(path, line):
            if path not in lines:
                lines[path] = (repo / path).read_text(encoding="utf-8", errors="replace").split("\n")
            return lines[path][line - 1]
        scope, documents, expected, compiled = truth([json.loads(line) for line in facts.read_text().splitlines()], set(paths),
                                                     cfg["questions"], review["questions"], read_line, cfg["suffix"], cfg.get("truth"))
        asked = {}
        for q, target in cfg["questions"].items():
            if "na" in target or "unmeasured" in target:
                continue
            at = lambda s: dict(zip(("path", "line"), compiled.defs[s]))
            asked[q] = {"class": target["class"], "symbol": target.get("symbol"), "key": target.get("key"),
                        **(at(target["symbol"]) if "symbol" in target else {"path": target.get("path", ""), "line": 1}),
                        **({"from": at(target["from"])} if "from" in target else {}), **({"prefix": target["prefix"]} if "prefix" in target else {}),
                        **({"overloads": [at(s) for s in target["overloads"]]} if "overloads" in target else {})}
        tool = cfg.get("producer") or ("scip-java" if cfg["suffix"] == ".java" else "scip-go")
        report = {"language": language, "repository": cfg["repository"], "commit": cfg["commit"],
                  "proofmesh_commit": subprocess.check_output(["git", "-C", HERE, "rev-parse", "HEAD"], text=True).strip(),
                  "truth": {"tool": tool, "version": cfg["tools"][tool]["version"], "image": cfg["image"]},
                  "facts_sha256": hashlib.sha256(facts.read_bytes()).hexdigest(), "scope": scope,
                  "classes": {q: t["class"] for q, t in cfg["questions"].items() if "class" in t},
                  "not_applicable": {q: t["na"] for q, t in cfg["questions"].items() if "na" in t},
                  "unmeasured": {q: t["unmeasured"] for q, t in cfg["questions"].items() if "unmeasured" in t},
                  "truth_sizes": {q: len(e.get("items", e.get("sites", ()))) for q, e in expected.items() if "shortest" not in e},
                  "review_agreement": {q: sum(expected[q]["sites"].values()) for q in review["questions"]}, "tiers": {}}
        # A language with a semantic adapter (Python's Pyright) never reads a SCIP index for its files, so its second tier is that adapter.
        second = cfg.get("second_tier", "SCIP fidelity")
        for tier in ("syntax", second):
            data = work / ("scip" if tier == "SCIP fidelity" else tier)
            env = {**os.environ, "PM_DATA_DIR": str(data), "PROOFMESH_HOST_MEMORY_MB": "512", "PROOFMESH_ADAPTER_MEMORY_MB": "256",
                   **cfg.get("index_env", {}), **(cfg.get("second_env", {}) if tier != "syntax" else {})}
            # An adapter path in the corpus is relative to the checkout, and a package folder to the cache the compiler restored into.
            env = {k: v.replace("{root}", str(HERE.parents[1])).replace("{cache}", str(cache)) for k, v in env.items()}

            def cli(*args):
                subprocess.run([HERE / "pm", *args], check=True, env=env, stdout=sys.stderr)
            cli("init")
            cli("repo", "add", repo)
            if tier == "SCIP fidelity":
                cli("scip", "add", repo, scip)
            build = index(repo, env)
            (work / "asked.json").write_text(json.dumps(asked))
            answers = json.loads(subprocess.check_output(["node", HERE / "ask.mjs", data, repo, data.name, work / "asked.json"], env=env))
            report["tiers"][tier] = {**build, **(syntax_structure(repo, env, compiled, documents, cfg.get("visibility", "import")) if tier == "syntax" else {}), "questions": {q: grade_class(asked[q]["class"], e, answers[q], compiled, documents, tier, asked[q]["path"]) for q, e in expected.items()}}
        report["by_class"] = {}
        for tier, result in report["tiers"].items():
            totals = report["by_class"][tier] = {}
            for q, row in result["questions"].items():
                cls = report["classes"][q]
                part = row["callers"] if cls == "callers" else row
                if cls != "path":
                    t = totals.setdefault(cls, Counter())
                    t.update({k: part[k] for k in ("hits", "reported", "expected")})
            report["by_class"][tier] = {cls: {**t, "precision": t["hits"] / t["reported"] if t["reported"] else None,
                                              "recall": t["hits"] / t["expected"] if t["expected"] else None} for cls, t in totals.items()}
        # The index and the syntax tier agree on a call site when the compiler truth and the syntax answer both hold it.
        syntax, scip_tier = (report["tiers"][t]["questions"] for t in ("syntax", second))
        report["agreed_fidelity"] = {}
        for q, e in expected.items():
            if "sites" in e:
                agreed = e["sites"] - Counter(map(tuple, syntax[q]["sites"]["missing"]))
                kept = agreed - Counter(map(tuple, scip_tier[q]["sites"]["missing"]))
                report["agreed_fidelity"][q] = {"agreed_sites": sum(agreed.values()), "kept_by_scip": sum(kept.values())}
        spot = {"commit": cfg["commit"], "truth": report["truth"], "facts_sha256": report["facts_sha256"], "seed": SEED, "rows": sample(expected, read_line, cfg["questions"])}
        for name, content in [("results.json", json.dumps(report, indent=2) + "\n"), ("results.md", markdown(report)),
                              ("summary.json", json.dumps(summary(report), indent=1) + "\n"),
                              ("sample.json", json.dumps(spot, indent=1, default=list) + "\n")]:
            (work / name).write_text(content)
            os.replace(work / name, output / name)
