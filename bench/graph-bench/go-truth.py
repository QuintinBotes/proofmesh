"""Prepare pinned inputs online, then extract compiler facts (scip-go, scip-java, scip-python, scip-ruby, scip-clang,
scip-php, scip-dotnet, rust-analyzer) twice offline for issue #9."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
CORPUS = json.loads((HERE / "corpus.json").read_text())
GO = CORPUS["go"]  # the language being run; main() points it at --lang
LANG = "go"


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def docker(cache, mounts, *command, offline, entrypoint=None):
    args = ["docker", "run", "--rm", "--pull=never", "--memory", "2g", "--memory-swap", "2g",
            "--platform", GO["platform"], "-v", f"{cache / 'src'}:/src:ro", "-w", "/src"]
    for name, value in {**GO["env"], **(GO["offline_env"] if offline else {})}.items():
        args.extend(["-e", f"{name}={value}"])
    if offline:
        args.extend(["--network", "none"])
    if entrypoint:
        args.extend(["--entrypoint", entrypoint])
    for host, dest in mounts:
        args.extend(["-v", f"{host}:{dest}"])
    return [*args, GO["image"], *command]


def prepare(cache):
    if cache.exists():
        raise SystemExit(f"Choose a new cache directory or run against {cache}.")
    cache.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=cache.parent) as tmp:
        stage = Path(tmp) / "cache"
        stage.mkdir()
        subprocess.run(["git", "clone", "--quiet", "--depth=1", "--branch", GO["tag"],
                        GO["repository"], stage / "src"], check=True)
        check_source(stage)
        (stage / "bin").mkdir()
        for name, asset in GO["tools"].items():
            if "url" not in asset:
                continue
            archive = Path(tmp) / (name + ".tar.gz")
            subprocess.run(["curl", "-fsSL", "--retry", "2", asset["url"], "-o", archive], check=True)
            if sha256(archive) != asset["sha256"]:
                raise SystemExit(f"{name} archive differs from its pinned digest.")
            with tarfile.open(archive) as tar:
                member = next(m for m in tar.getmembers() if Path(m.name).name == name and m.isfile())
                exe = stage / "bin" / name
                exe.write_bytes(tar.extractfile(member).read())
                exe.chmod(0o755)
        subprocess.run(["docker", "pull", "--platform", GO["platform"], GO["image"]], check=True)
        if LANG == "java":
            warm_java(stage)
        elif LANG == "go":
            (stage / "modules").mkdir()
            for args in [["mod", "download"], ["mod", "verify"]]:
                subprocess.run(docker(stage, [(stage / "modules", "/go/pkg/mod")], "go", *args, offline=False), check=True)
        elif LANG == "rust":
            warm_rust(stage)
        elif LANG == "php":
            warm_php(stage)
        elif LANG == "csharp":
            warm_csharp(stage)
        stage.rename(cache)


def java_index(cache, work, offline):
    """scip-java over Maven in a copy of the checkout. javapoet's pom names Error Prone's javac, which cannot run on the
    JDK 17 the SemanticDB plugin needs, so that one line is dropped from the copy; sources are untouched."""
    mounts = [(cache / "m2", "/root/.m2"), (cache / "coursier", "/root/.cache/coursier"), (work, "/work")]
    script = ("cp -r /src /work/repo && cd /work/repo && sed -i '/<compilerId>javac-with-errorprone/d' pom.xml && "
              "scip-java index --build-tool maven --output /work/index.scip -- --batch-mode clean verify -DskipTests -Dcheckstyle.skip=true")
    subprocess.run(docker(cache, mounts, "-c", script, offline=offline, entrypoint="sh"), check=True, stdout=subprocess.DEVNULL)


def warm_java(stage):
    """Fetch every Maven and JDK download once online, so the compiler runs need no network."""
    (stage / "m2").mkdir()
    (stage / "coursier").mkdir()
    with TemporaryDirectory(dir=stage) as work:
        java_index(stage, Path(work), offline=False)


def warm_rust(stage):
    """Fetch the crates once online and keep the lockfile and the rust-analyzer component the image's rustup installs."""
    (stage / "cargo").mkdir()
    script = ("mkdir /work && cp -a /src/. /work && cd /work && cargo fetch && cp Cargo.lock /stage/Cargo.lock && rustup component add rust-analyzer "
              "&& cp \"$(rustup which rust-analyzer)\" /stage/bin/rust-analyzer")
    mounts = [(stage / "cargo", "/usr/local/cargo/registry"), (stage, "/stage")]
    subprocess.run(docker(stage, mounts, "-c", script, offline=False, entrypoint="sh"), check=True)


def csharp_index(cache, work, offline):
    """scip-dotnet over the library and its tests in a copy of the checkout, restoring from the NuGet cache the online run filled."""
    mounts = [(cache / "bin", "/tool:ro"), (cache / "nuget", "/root/.nuget/packages"), (work, "/out")]
    projects = " ".join(GO["projects"])
    restore = " && ".join(f"dotnet restore -v q {p} >&2" for p in GO["projects"])
    script = (f"cp -a /src /work && cd /work && {restore} && /tool/scip-dotnet index {projects} --output /out/index.scip >&2")
    subprocess.run(docker(cache, mounts, "-c", script, offline=offline, entrypoint="sh"), check=True, stdout=subprocess.DEVNULL)
    # The extents come from the host's parser: the SDK image has no Python.
    (work / "extents.json").write_text(subprocess.check_output(["python3", "-B", str(HERE / "extents.py"), "csharp", str(cache / "src")], text=True))


def warm_csharp(stage):
    """Install the pinned scip-dotnet and fetch every NuGet package once online, so the compiler runs need no network."""
    (stage / "nuget").mkdir()
    version = GO["tools"]["scip-dotnet"]["package_version"]  # the NuGet package; the index names the tool 0.1.0-SNAPSHOT
    subprocess.run(docker(stage, [(stage / "bin", "/stage")], "-c", f"dotnet tool install --tool-path /stage scip-dotnet --version {version} >&2", offline=False, entrypoint="sh"), check=True)
    with TemporaryDirectory(dir=stage) as work:
        csharp_index(stage, Path(work), offline=False)


def warm_php(stage):
    """Install Slim's dependencies once online from the committed lockfile (php-composer.lock), so the indexer needs no network."""
    (stage / "vendor").mkdir()
    shutil.copy(HERE / "php-composer.lock", stage / "composer.lock")
    script = "cp -a /src/. /work && cp /lock/composer.lock /work/ && cd /work && composer install --no-interaction --no-progress --ignore-platform-reqs && cp -a vendor/. /stage/vendor/"
    subprocess.run(["docker", "run", "--rm", "-v", f"{stage / 'src'}:/src:ro", "-v", f"{stage / 'composer.lock'}:/lock/composer.lock:ro",
                    "-v", f"{stage / 'vendor'}:/stage/vendor", "composer:2", "sh", "-c", script], check=True)


def check_source(cache):
    def git(*args):
        return subprocess.check_output(["git", "-C", cache / "src", *args], text=True).strip()
    if git("rev-parse", "HEAD") != GO["commit"] or git("status", "--porcelain", "--ignored"):
        raise SystemExit("The checkout differs from the pinned clean input.")
    if not (cache / "src" / GO["license_file"]).is_file():
        raise SystemExit("Missing corpus license.")


# Producers with no SymbolInformation.kind nor enclosing ranges: a callable's symbol ends `).`, and its body extent
# comes from the language's own parser (extents.py, extents.rb) run in the same container.
INFER = ("python", "ruby", "c", "php", "csharp")


CALLABLE_SYMBOL = re.compile(r"\)\.$")  # scip-python, scip-ruby and scip-clang name a function or method `name().`


def index_with_compiler(cache, work, mounts):
    """Run the language's SCIP producer offline; it leaves index.scip (and extents.json, where needed) in work."""
    if LANG == "java":
        return java_index(cache, work, offline=True)
    if LANG == "csharp":
        return csharp_index(cache, work, offline=True)
    if LANG == "go":
        return subprocess.run(docker(cache, [(cache / "modules", "/go/pkg/mod:ro"), *mounts], "/tool/scip-go", "--output", "/out/index.scip", offline=True), check=True)
    name, _, version = GO.get("package", "").partition("@")
    copy = "mkdir -p /work/repo && cp -a /src/. /work/repo && cd /work/repo && "
    if LANG == "python":
        # click uses the src layout: without src on the search path, `import click` in its tests resolves to nothing. Pyright's platform is
        # "All": on Linux it treats `assert sys.platform == "win32"` and `if sys.platform == ...` branches as unreachable and emits no
        # definition for the functions in them, though they are declared (Python's own parser, extents.py, lists each one).
        extra, code = [(HERE / "extents.py", "/extents.py:ro")], (
            copy + "echo '{\"extraPaths\":[\"src\"],\"pythonPlatform\":\"All\"}' > pyrightconfig.json && "
            f"scip-python index . --project-name {name} --project-version {version} --output /out/index.scip --quiet >&2 && python3 /extents.py python /src > /out/extents.json")
    elif LANG == "ruby":
        # scip-ruby records no implementation relationship and no occurrence for a required file, so two more facts come from the same image: Sorbet's
        # symbol table (`--print=symbol-table-json`, the superclass and mixins it resolved) and, from Ruby's own parser and load-path search, imports.rb.
        extra, code = [(HERE / "extents.rb", "/extents.rb:ro"), (HERE / "imports.rb", "/imports.rb:ro")], (
            copy + f"scip-ruby --index-file /out/index.scip --print=symbol-table-json:/out/symbols.json --gem-metadata {name}@{version} . >&2 && "
            "ruby /extents.rb /src > /out/extents.json && ruby --disable-gems /imports.rb /src > /out/imports.json")
    elif LANG == "c":
        extra, code = [(HERE / "extents.py", "/extents.py:ro")], (
            copy + "cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON -DENABLE_CJSON_TEST=ON >&2 && scip-clang --compdb-path build/compile_commands.json "
            "--index-output-path /out/index.scip --no-progress-report -j 2 >&2 && python3 /extents.py c /src > /out/extents.json")
    elif LANG == "php":
        extra, code = [(HERE / "extents.php", "/extents.php:ro"), (cache / "vendor", "/vendor:ro"), (cache / "composer.lock", "/lock/composer.lock:ro")], (
            copy + "cp -a /vendor vendor && cp /lock/composer.lock . && scip-php >&2 && cp index.scip /out/index.scip && php /extents.php /src > /out/extents.json")
    else:
        extra, code = [(cache / "cargo", "/usr/local/cargo/registry"), (cache / "Cargo.lock", "/lock/Cargo.lock:ro")], (
            "export LD_LIBRARY_PATH=$(rustc --print sysroot)/lib && " + copy + "cp /lock/Cargo.lock . && /tool/rust-analyzer scip . --output /out/index.scip >&2 && "
            # rust-analyzer records no implementation relationship, so rustdoc's JSON (the compiler's own list of each trait's impls, private items included) supplies them.
            "RUSTC_BOOTSTRAP=1 cargo rustdoc --offline --locked --lib -- --document-private-items -Z unstable-options --output-format json >&2 && "
            f"cp target/doc/{GO['crate']}.json /out/rustdoc.json")
    subprocess.run(docker(cache, [*mounts, *extra], "-c", code, offline=True, entrypoint="sh"), check=True, stdout=subprocess.DEVNULL)


def rustdoc_implementations(rustdoc, index, crate):
    """The `impl Trait for Type` pairs of rustdoc's JSON as relationship rows between rust-analyzer's own symbols: the crate's traits and types,
    never a blanket impl, a synthetic auto-trait impl or one for an outside type. A path rustdoc names (`map::core::IndexMapCore`) is the symbol
    `<package> map/core/IndexMapCore#`; it must match exactly one symbol the index defines, or the run fails rather than guess."""
    defined = {o["symbol"]: d["relative_path"] for d in index["documents"] for o in d.get("occurrences", []) if o.get("symbol_roles", 0) & 1}

    def symbol(item):
        where = rustdoc["paths"].get(str(item))
        if not where or where["crate_id"] != 0:
            return None
        tail = "/".join(where["path"][1:]) + "#"
        found = [s for s in defined if re.fullmatch(rf"rust-analyzer cargo {re.escape(crate)} \S+ {re.escape(tail)}", s)]
        if len(found) != 1:
            raise ValueError(f"rustdoc names {'::'.join(where['path'])}, which matches {len(found)} symbols of the index")
        return found[0]
    rows = []
    for item in rustdoc["index"].values():
        impl = item["inner"].get("impl")
        if not impl or not impl.get("trait") or impl.get("is_synthetic") or impl.get("blanket_impl") or "resolved_path" not in impl["for"]:
            continue
        trait, kind = symbol(impl["trait"]["id"]), symbol(impl["for"]["resolved_path"]["id"])
        if trait and kind:
            rows.append(["relationship", defined[kind], kind, {"symbol": trait, "is_implementation": True}])
    return rows


def sorbet_implementations(table, index, package):
    """The superclass and mixin pairs of Sorbet's symbol table as relationship rows between scip-ruby's own symbols: a class's superclass, and
    the modules it includes or prepends (`extend` mixes into the singleton class, which is no type of the class). Sorbet resolves each name through
    the lexical nesting, so `class Foo < Base` inside `module Rack::Protection` is `Rack::Protection::Base`. A type the index does not define
    (Object, a stdlib module, a gem outside the repository) is no target; a Sorbet class that names a defined target must itself be one symbol
    of the index, or the run fails rather than guess."""
    defined = {o["symbol"]: d["relative_path"] for d in index["documents"] for o in d.get("occurrences", []) if o.get("symbol_roles", 0) & 1}
    prefix = f"scip-ruby gem {package.replace('@', ' ')} "
    names, classes, nodes = {}, [], {}

    def walk(node, path):
        here = path if node["name"]["name"] == "<root>" else [*path, node["name"]["name"]]
        names[node["id"]] = (here, node["name"]["kind"])
        nodes[node["id"]] = node
        # Sorbet rewrites a `describe "x" do` block into a class named `<describe 'x'>`, which scip-ruby also names in a symbol, in backticks. It is
        # a scope a class can be declared in, but no type of the program: it is never an implementer, and a class inside it is.
        if node["kind"] == "CLASS_OR_MODULE" and node["name"]["kind"] == "CONSTANT" and here and not here[-1].startswith("<"):
            classes.append(node)
        for child in node.get("children", []):
            walk(child, here)
    walk(table, [])

    def symbol(item):
        where = names.get(item)
        if not where or where[1] != "CONSTANT":
            return None
        wanted = prefix + "".join((p if re.fullmatch(r"[\w+$-]+", p) else "`" + p.replace("`", "``") + "`") + "#" for p in where[0])
        return wanted if wanted in defined else None
    rows = []
    for node in classes:
        owner = symbol(node["id"])
        # Sorbet lists a class's mixins with the modules they include themselves (ContentFor includes Capture, which includes EngineTracking, and lists
        # both), so the direct ones are those no other mixin of the class brings in. A module included both directly and through another is counted once.
        mixins = node.get("mixins", [])
        direct = [m for m in mixins if not any(m in nodes[o].get("mixins", []) for o in mixins if o != m and o in nodes)]
        for target in ([node["superClass"]] if "superClass" in node else []) + direct:
            kind = symbol(target)
            if not kind:
                continue
            if not owner:
                raise ValueError(f"Sorbet names {'::'.join(names[node['id']][0])} as a subtype of {kind}, which the index does not define")
            rows.append(["relationship", defined[owner], owner, {"symbol": kind, "is_implementation": True}])
    return rows


def fact_lines(index, extents=None, infer=False, internal_only=False, skip=None, extra_rows=()):
    docs = index.get("documents", [])
    if not docs or not any(d.get("occurrences") for d in docs):
        raise ValueError("SCIP produced no documents or occurrences")
    rows = []
    end = {(p, line): last for p, line, last in extents or ()}
    skip = re.compile(skip) if skip else None  # scip-ruby reports an instance variable in some runs only, so a corpus names such symbols to drop
    # scip-clang names a system header's type after the translation unit that met it first, so a run repeats only
    # without those references: keep a site whose symbol is defined in the index, is document-local or names an #include.
    defined = {o["symbol"] for d in docs for o in d.get("occurrences", []) if o.get("symbol") and o.get("symbol_roles", 0) & 1}
    for doc in docs:
        path = doc["relative_path"]
        for occ in doc.get("occurrences", []):
            errors = [d["message"] for d in occ.get("diagnostics", []) if d.get("severity") == 1]
            if errors:
                raise ValueError(f"Compiler error in {path}: {errors[0]}")
            if occ.get("symbol") and not (skip and skip.search(occ["symbol"])) and (not internal_only or occ["symbol"] in defined or occ["symbol"].startswith("local ") or "`<file>/" in occ["symbol"]):
                span = occ.get("TypedRange") or occ.get("range")
                if not span:
                    raise ValueError(f"Missing location for {occ['symbol']} in {path}")
                enclosing = occ.get("TypedEnclosingRange") or occ.get("enclosing_range")
                last = end.get((path, span[0] + 1)) if isinstance(span, list) else None
                if not enclosing and last and occ.get("symbol_roles", 0) & 1 and CALLABLE_SYMBOL.search(occ["symbol"]):
                    enclosing = [span[0], 0, last, 0]  # up to the start of the line after the body's last line
                rows.append(["site", path, doc.get("position_encoding", 0), occ["symbol"],
                             occ.get("symbol_roles", 0), span, enclosing])
        for symbol in doc.get("symbols", []):
            if skip and skip.search(symbol["symbol"]):
                continue
            kind = symbol.get("kind", 0) or (17 if infer and CALLABLE_SYMBOL.search(symbol["symbol"]) else 0)
            rows.append(["symbol", path, symbol["symbol"], kind, symbol.get("display_name", "")])
            for rel in symbol.get("relationships", []):
                rows.append(["relationship", path, symbol["symbol"], rel])
    return sorted(json.dumps(row, sort_keys=True, ensure_ascii=False, separators=(",", ":")) for row in [*rows, *extra_rows])


def run(cache, output, index_output=None):
    check_source(cache)
    for name, asset in GO["tools"].items():
        if "binary_sha256" in asset and sha256(cache / "bin" / name) != asset["binary_sha256"]:
            raise SystemExit(f"The prepared {name} differs from the configured release.")
    if LANG == "go":
        subprocess.run(docker(cache, [(cache / "modules", "/go/pkg/mod:ro")],
                              "go", "mod", "verify", offline=True), check=True)
    if output == cache or cache in output.parents:
        raise SystemExit("Choose an output outside the prepared compiler inputs.")
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as tmp:
        root = Path(tmp)
        digests = []
        for number in range(2):
            work = root / str(number)
            work.mkdir()
            mounts = [(cache / "bin", "/tool:ro"), (work, "/out")]
            index_with_compiler(cache, work, mounts)
            index = json.loads(subprocess.check_output(docker(cache, mounts, "print", "--json", "/out/index.scip",
                                                             offline=True, entrypoint="/tool/scip")))
            tool = index["metadata"]["tool_info"]
            producer = GO.get("producer") or ("scip-java" if LANG == "java" else "scip-go")
            if tool["name"] != producer or tool["version"] != GO["tools"][producer]["version"]:
                raise ValueError(f"Unexpected compiler producer: {tool}")
            extents = work / "extents.json"
            rustdoc = work / "rustdoc.json"
            implementations = rustdoc_implementations(json.loads(rustdoc.read_text()), index, GO["crate"]) if rustdoc.exists() else ()
            if (work / "symbols.json").exists():
                implementations = [*sorbet_implementations(json.loads((work / "symbols.json").read_text()), index, GO["package"]),
                                   *(["import", a, b] for a, b in json.loads((work / "imports.json").read_text()))]
            facts = fact_lines(index, json.loads(extents.read_text()) if extents.exists() else None, LANG in INFER, LANG == "c", GO.get("drop_symbols"), implementations)
            candidate = work / "facts.jsonl"
            candidate.write_bytes(("\n".join(facts) + "\n").encode("utf-8"))
            digests.append(sha256(candidate))
        if digests[0] != digests[1]:
            raise SystemExit("The two independent compiler runs produced different facts.")
        if index_output is not None:
            os.replace(work / "index.scip", index_output)
        os.replace(candidate, output)
        print(json.dumps({"commit": GO["commit"], "tool": index["metadata"]["tool_info"],
                          "documents": len(index["documents"]), "facts": len(facts), "sha256": digests[0]}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["prepare", "run", "score"])
    parser.add_argument("cache", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--lang", choices=sorted(CORPUS), default="go")
    args = parser.parse_args()
    GO, LANG = CORPUS[args.lang], args.lang
    if (args.command != "prepare") != bool(args.out):
        parser.error("run requires --out FILE, score requires --out DIR, and prepare takes only the cache directory")
    allowed = json.loads((HERE.parents[1] / "policy/licenses.json").read_text())["allowed"]
    if GO["license"] not in allowed:
        raise SystemExit(f"{args.lang} corpus license {GO['license']} is outside the allowlist.")
    # Imported here, beside the script, so the tests that load this file with runpy for its helpers need no lock module on sys.path.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from bench_lock import bench_lock
    with bench_lock():
        if args.command == "prepare":
            prepare(args.cache.resolve())
        elif args.command == "score":
            from go_callers import score
            cache, output = args.cache.resolve(), args.out.resolve()
            if output == cache or cache in output.parents:
                parser.error("Choose a results directory outside the compiler inputs.")
            if not cache.exists():
                prepare(cache)
            score(GO, cache, output, run, args.lang)
        else:
            run(args.cache.resolve(), args.out.resolve())
