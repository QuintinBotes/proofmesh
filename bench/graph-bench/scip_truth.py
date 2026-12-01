"""Ground truth for the graph-benchmark question classes (issue #9), read from compiler (SCIP) facts.

The facts are the rows go-truth.py writes: a "site" is an occurrence, a "symbol" a declaration, a "relationship"
a declared implementation. Nothing here reads ProofMesh. A question class a corpus cannot ask is `n/a` in corpus.json.
"""

from collections import Counter, defaultdict
import re

CALLABLE = {9, 17, 26, 66, 80}  # SCIP kinds Constructor, Function, Method, AbstractMethod, StaticMethod
PACKAGE = re.compile(r"`([^`]+)`/$")  # a scip-go package symbol, as an import path names it
DEPTH = 3  # Q7 and the tests class follow callers this far


def positions(span):
    """Start and exclusive end positions in compact or typed SCIP ranges."""
    if isinstance(span, list):
        return (span[0], span[1]), (span[-2] if len(span) == 4 else span[0], span[-1])
    data, = span.values()
    line = data.get("line", 0)
    return ((data.get("start_line", line), data.get("start_character", 0)),
            (data.get("end_line", line), data.get("end_character", 0)))


FILE_SYMBOL = re.compile(r"`<file>/([^`]+)`/$")  # a scip-clang file symbol, as an #include names it
# Where an import statement starts; one that opens a bracket (Python `(`, Rust `{`) on its first line ends at `)` or `;`.
IMPORT_START = {"python": re.compile(r"^\s*(import|from)\s"), "rust": re.compile(r"^\s*(pub(\([^)]*\))?\s+)?(use|mod)\s"), "php": re.compile(r"^\s*use\s")}
IMPORT_END = {"python": ")", "rust": ";", "php": ";"}
DEFAULT = {"test": r"_test\.go$|(^|/)src/test/", "imports": "auto"}


class Facts:
    def __init__(self, rows, tracked, read_line, profile=None):
        self.tracked, self.read_line = tracked, read_line
        self.profile = {**DEFAULT, **(profile or {})}
        self.test = re.compile(self.profile["test"])
        # A SCIP "local N" symbol is unique within its document only.
        rows = [r[:2] + [f"{r[1]}:{r[2]}" if r[2].startswith("local ") else r[2]] + r[3:] if r[0] == "symbol" else r for r in rows]
        rows = [r[:3] + [f"{r[1]}:{r[3]}" if r[3].startswith("local ") else r[3]] + r[4:] if r[0] == "site" else r for r in rows]
        if self.profile.get("scope_redefined"):
            # A C `main` has one external-linkage symbol across translation units: scope a symbol defined in several files to each.
            where = defaultdict(set)
            for r in rows:
                if r[0] == "site" and r[4] & 1:
                    where[r[3]].add(r[1])
            many = {s for s, paths in where.items() if len(paths) > 1}
            rows = [r[:3] + [f"{r[1]}:{r[3]}"] + r[4:] if r[0] == "site" and r[3] in many and r[1] in where[r[3]] else
                    r[:2] + [f"{r[1]}:{r[2]}"] + r[3:] if r[0] == "symbol" and r[2] in many and r[1] in where[r[2]] else r for r in rows]
        self.rows = rows
        self.sites = [r for r in rows if r[0] == "site" and r[1] in tracked]
        self.documents = {r[1] for r in rows}
        self.kind = {r[2]: r[3] for r in rows if r[0] == "symbol"}
        self.implements = [(r[2], r[3]["symbol"]) for r in rows if r[0] == "relationship" and r[3].get("is_implementation")]
        self.defs = {}  # symbol -> (path, 1-based line) of its declaration
        self.def_sites = defaultdict(list)  # symbol -> every (path, line) that declares it: scip-dotnet gives same-named types one symbol
        self.callables = defaultdict(list)  # path -> (first, last, decl line, symbol)
        for _, path, _, symbol, roles, span, enclosing in self.sites:
            if roles & 1:
                line = positions(span)[0][0] + 1
                self.defs.setdefault(symbol, (path, line))
                if (path, line) not in self.def_sites[symbol]:
                    self.def_sites[symbol].append((path, line))
                if enclosing and self.kind.get(symbol) in CALLABLE:
                    first, last = positions(enclosing)
                    self.callables[path].append((first, last, line, symbol))
        self.callers = defaultdict(list)  # callee symbol -> (caller symbol, site path, site line)
        self.unattributed = 0  # references to a callable outside any callable, such as a field initialiser
        for _, path, _, symbol, roles, span, _ in self.sites:
            if roles & 1 or self.kind.get(symbol) not in CALLABLE:
                continue
            start, end = positions(span)
            owner = [s for s in self.callables[path] if s[0] <= start and end <= s[1]]
            if owner:
                self.callers[symbol].append((min(owner, key=lambda s: (s[1][0] - s[0][0], s[1][1] - s[0][1]))[3], path, start[0] + 1))
            else:
                self.unattributed += 1
        self.files = {p for p, _ in self.defs.values()}
        if self.profile.get("implements") == "php":
            self.php_heritage()
        if self.profile.get("implements") == "python":
            self.python_heritage()
        self.by_package = defaultdict(set)  # Go import path -> files declaring in it
        for symbol, (path, _) in self.defs.items():
            m = re.search(r"`([^`]+)`/", symbol)
            if m:
                self.by_package[m.group(1)].add(path)
        self.by_namespace = defaultdict(set)  # scip-dotnet namespace symbol -> files declaring a type in it
        for symbol, (path, _) in self.defs.items():
            head, _, rest = symbol.rpartition("/")
            if self.profile["imports"] == "csharp" and rest.endswith("#") and "#" not in rest[:-1]:
                self.by_namespace[head + "/"].add(path)
        self.imports = self.import_graph()
        if self.profile["imports"] == "php":
            self.php_source_imports()
        if self.profile["imports"] == "csharp":
            self.csharp_source_usings()

    def namespaces_of(self, path):
        """Every `namespace X` a C# file declares."""
        found = []
        for number in range(1, 2000):
            try:
                m = re.match(r"\s*namespace\s+([\w.]+)", self.read_line(path, number).lstrip("\ufeff"))
            except IndexError:
                break
            if m:
                found.append(m.group(1))
        return found

    def csharp_source_usings(self):
        """scip-dotnet names a namespace by its last segment only (`Pipeline/` is both MediatR.Pipeline and MediatR.Tests.Pipeline) and
        emits no occurrence for some using lines, so a top-level `using A.B;` in any tracked file imports every file declaring a namespace
        that is A.B or a dotted prefix of it (the parts of the name that bind to a namespace)."""
        declared = {f: self.namespaces_of(f) for f in self.files if f.endswith(".cs")}
        for path in sorted(p for p in self.tracked & self.documents if p.endswith(".cs")):  # only files the compiler indexed
            for number in range(1, 80):
                try:
                    text = self.read_line(path, number)
                except IndexError:
                    break
                m = re.match(r"using\s+(?!static\b)([\w.]+)\s*;", text.lstrip("\ufeff"))
                if not m:
                    continue
                used = m.group(1) + "."
                for f, spaces in declared.items():
                    if f != path and any(used.startswith(n + ".") for n in spaces):
                        self.imports.setdefault(path, set()).add(f)

    def php_source_imports(self):
        """scip-php emits no occurrences for some files (RouteTest.php among them), so a top-level `use A\\B;` in any tracked
        file, test files included, is also an import of the file declaring the type `A/B`."""
        declared = {}  # `A/B#` -> declaring file
        for symbol, (path, _) in self.defs.items():
            if symbol.endswith("#"):
                declared[symbol.rsplit(" ", 1)[-1]] = path
        for path in sorted(p for p in self.tracked if p.endswith(".php")):
            for number in range(1, 400):
                try:
                    text = self.read_line(path, number)
                except IndexError:
                    break
                m = re.match(r"use\s+\\?([\w\\]+)(\s+as\s+\w+)?\s*;", text)
                target = m and declared.get(m.group(1).replace("\\", "/") + "#")
                if target and target != path:
                    self.imports.setdefault(path, set()).add(target)

    def php_heritage(self):
        """scip-php records no implementation relationship: a type named after `implements` or `extends` in a class or interface
        header is read as one, the implementer being the last type declared at or before that line."""
        types = defaultdict(list)  # path -> (line, symbol) of each type declaration
        for symbol, (path, line) in self.defs.items():
            if symbol.endswith("#"):
                types[path].append((line, symbol))
        for _, path, _, symbol, roles, span, _ in self.sites:
            if roles & 1 or not symbol.endswith("#"):
                continue
            (line, col), _ = positions(span)
            head = self.read_line(path, line + 1)[:col]
            for back in range(1, 6):
                if re.search(r"\b(class|interface|trait|enum)\s", head):
                    break
                head = self.read_line(path, line + 1 - back) + " " + head
            if not re.search(r"\b(class|interface)\s+\w+[^{;]*\b(implements|extends)\b[^{;]*$", head):
                continue
            owner = [t for t in sorted(types[path]) if t[0] <= line + 1]
            if owner and owner[-1][1] != symbol:
                self.implements.append((owner[-1][1], symbol))

    def python_heritage(self):
        """scip-python leaves out the implementation relationship of some classes (click's File and Path, each `class X(ParamType)`),
        though its own index has a reference to the base at the class header. A class symbol referenced in the base list of a
        `class Name(...)` header, a keyword argument such as `metaclass=` and a subscript such as `Base[T]` excluded, is read as a
        base of the class that header declares, whether or not the producer wrote the relationship."""
        types = {(path, symbol) for symbol, (path, _) in self.defs.items() if symbol.endswith("#")}
        known = set(self.implements)
        for _, path, _, symbol, roles, span, _ in self.sites:
            if roles & 1 or not symbol.endswith("#"):
                continue
            (line, col), _ = positions(span)
            head = self.read_line(path, line + 1)[:col]
            for back in range(1, 6):
                if re.search(r"\bclass\s+\w+\s*\(", head) or line + 1 - back < 1:
                    break
                head = self.read_line(path, line + 1 - back) + " " + head
            header = re.search(r"\bclass\s+(\w+)\s*\(([^()]*)$", head)
            if not header or not re.search(r"(^|,)\s*(\w+\.)*$", header.group(2)):
                continue
            owner = [s for p, s in types if p == path and re.search(rf"[/.]{header.group(1)}#$", s)]
            if len(owner) == 1 and owner[0] != symbol and (owner[0], symbol) not in known:
                self.implements.append((owner[0], symbol))
                known.add((owner[0], symbol))

    def in_import(self, kind, path, line):
        """Whether a 1-based line is inside a Python or Rust import statement, which may span lines."""
        start, end = IMPORT_START[kind], IMPORT_END[kind]
        if start.match(self.read_line(path, line)):
            return True
        for first in range(line - 1, max(line - 40, 0), -1):
            text = self.read_line(path, first)
            if start.match(text):
                opened = "(" in text if kind == "python" else "{" in text
                return opened and not any(end in self.read_line(path, n) for n in range(first, line))
        return False

    def import_graph(self):
        """file -> files it imports: a compiler-resolved name on an import line, an import path (Go) or an #include (C)."""
        kind, graph = self.profile["imports"], defaultdict(set)
        if kind == "ruby":
            # Rows the truth run added from Ruby's own parser and load-path search (imports.rb): scip-ruby has no occurrence for a required file.
            for r in self.rows:
                if r[0] == "import" and r[1] in self.tracked and r[2] in self.tracked:
                    graph[r[1]].add(r[2])
            return {k: v - {k} for k, v in graph.items() if v - {k}}
        for _, path, _, symbol, roles, span, _ in self.sites:
            if roles & 1 or kind == "none":
                continue
            (line, col), _ = positions(span)
            if kind == "c":
                m = FILE_SYMBOL.search(symbol)
                if m and m.group(1) in self.tracked:
                    graph[path].add(m.group(1))
                continue
            if kind in IMPORT_START:
                if symbol in self.defs and self.in_import(kind, path, line + 1):
                    graph[path].add(self.defs[symbol][0])
                continue
            text = self.read_line(path, line + 1)
            if kind == "csharp":
                if text.lstrip().startswith("using ") and symbol.endswith("/"):
                    pass  # using lines are read from the source: csharp_source_usings
                # A type used from another file is an import, same namespace or not (the owner's csharp#3 decision).
                elif symbol in self.defs and symbol.endswith("#"):
                    graph[path].add(self.defs[symbol][0])
                continue
            package = PACKAGE.search(symbol)
            if package and text[max(col - 1, 0):col] == '"':
                graph[path] |= self.by_package.get(package.group(1), set()) - {path}
            elif text.lstrip().startswith("import ") and symbol in self.defs:
                graph[path].add(self.defs[symbol][0])
        return {k: v - {k} for k, v in graph.items() if v - {k}}

    def callers_of(self, target):
        """Distinct call sites of target: (caller path, caller line, site path, site line)."""
        return Counter((*self.defs[c], p, l) for c, p, l in self.callers[target])

    def reaching(self, target, depth):
        seen, frontier = {target}, {target}
        for _ in range(depth):
            frontier = {c for t in frontier for c, _, _ in self.callers[t]} - seen
            seen |= frontier
        return seen - {target}

    def shortest(self, source, target):
        """Hop count of the shortest call path from source to target."""
        dist, frontier = {target: 0}, [target]
        while frontier and source not in dist:
            nxt = []
            for t in frontier:
                for c, _, _ in self.callers[t]:
                    if c not in dist:
                        dist[c] = dist[t] + 1
                        nxt.append(c)
            frontier = nxt
        return dist.get(source)

    def edges(self):
        return sorted({(self.defs[c], self.defs[t]) for t, v in self.callers.items() for c, _, _ in v if t in self.defs})

    def dependents(self, path):
        reverse = defaultdict(set)
        for importer, targets in self.imports.items():
            for t in targets:
                reverse[t].add(importer)
        seen, frontier = set(), {path}
        while frontier:
            frontier = {i for t in frontier for i in reverse[t]} - seen - {path}
            seen |= frontier
        return seen


def derive(facts, question):
    """The expected answer of one question: a dict whose `items` are what a correct answer lists."""
    cls = question["class"]
    if cls == "callers":
        # `overloads` are the compiler's symbols for the other overloads of one method: scip-dotnet puts every call of a generic instantiation on the first of them.
        sites = sum((facts.callers_of(s) for s in [question["symbol"], *question.get("overloads", [])]), Counter())
        return {"sites": sites, "items": {s[:2] for s in sites}}
    if cls in ("callers3", "tests"):
        items = {facts.defs[s] for s in facts.reaching(question["symbol"], DEPTH) if s in facts.defs}
        return {"items": {i for i in items if facts.test.search(i[0]) or cls == "callers3"}}
    if cls == "implementers":
        found = {s for s, t in facts.implements if t == question["symbol"] and facts.kind.get(s) not in CALLABLE and s in facts.defs}
        # scip-dotnet names a type by its last namespace segment, so same-named types of `A.Tests` and `B.Tests` share one symbol: each declaration of it is an implementer.
        return {"items": {d for s in found for d in (facts.def_sites[s] if facts.profile.get("declarations") == "all" else [facts.defs[s]])}}
    if cls == "importers":
        return {"items": {f for f, ts in facts.imports.items() if question["path"] in ts}}
    if cls == "dependents":
        return {"items": facts.dependents(question["path"])}
    if cls == "type_users":
        defined = facts.defs[question["symbol"]][0]
        return {"items": {p for _, p, _, s, r, _, _ in facts.sites if s == question["symbol"] and not r & 1 and p != defined}}
    if cls == "path":
        return {"shortest": facts.shortest(question["from"], question["symbol"]), "edges": facts.edges()}
    if cls == "roots":
        imported = {t for ts in facts.imports.values() for t in ts}
        return {"items": {f for f in facts.files if f.startswith(question["prefix"]) and f not in imported}}
    raise ValueError(f"unknown question class {cls}")
