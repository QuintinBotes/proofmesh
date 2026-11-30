"""Function extents for the SCIP indexers that give none (scip-python, scip-clang), printed as JSON rows
[path, name line, last line], lines 1-based. Run inside the indexer's container. Usage: extents.py python|c ROOT"""

import ast
import json
from pathlib import Path
import re
import sys


def python(root):
    for file in sorted(root.rglob("*.py")):
        try:
            tree = ast.parse(file.read_text(encoding="utf-8"))
        except (SyntaxError, UnicodeDecodeError):
            continue
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                yield [file.relative_to(root).as_posix(), node.lineno, node.end_lineno]


def blank(text):
    """The source with comments, strings, character literals and preprocessor lines turned to spaces, newlines kept."""
    drop = re.compile(r'/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'|^[ \t]*#(?:\\\n|[^\n])*', re.S | re.M)
    return drop.sub(lambda m: re.sub(r"[^\n]", " ", m.group()), text)


def c(root):
    """A top-level `{` that follows `name(...)` opens a function body; its matching `}` closes it."""
    for file in sorted(p for p in root.rglob("*") if p.suffix in (".c", ".h")):
        text = blank(file.read_text(encoding="utf-8", errors="replace"))
        depth, start = 0, 0
        for i, ch in enumerate(text):
            if ch == "{":
                if depth == 0:
                    start = i
                depth += 1
            elif ch == "}" and depth:
                depth -= 1
                if depth == 0:
                    head = text[:start].rstrip()
                    if head.endswith(")"):
                        level, j = 0, len(head) - 1
                        while j >= 0:
                            level += (head[j] == ")") - (head[j] == "(")
                            if level == 0:
                                break
                            j -= 1
                        name = re.search(r"([A-Za-z_]\w*)\s*$", head[:j])
                        if name:
                            yield [file.relative_to(root).as_posix(), text.count("\n", 0, name.start(1)) + 1, text.count("\n", 0, i) + 1]


def csharp(root):
    """A `{` that follows `name(...)` (with an optional `: base(...)` or `where` tail) opens a member body, and `name(...) =>` an
    expression body that ends at its `;`. Statements such as `if (x) {` and lambdas are rows too, which no definition's line matches."""
    drop = re.compile(r'/\*.*?\*/|//[^\n]*|@"(?:""|[^"])*"|"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'|^[ \t]*#[^\n]*', re.S | re.M)
    for file in sorted(root.rglob("*.cs")):
        text = drop.sub(lambda m: re.sub(r"[^\n]", " ", m.group()), file.read_text(encoding="utf-8-sig", errors="replace"))
        rel, stack = file.relative_to(root).as_posix(), []
        line = lambda i: text.count("\n", 0, i) + 1
        for m in re.finditer(r"\{|\}|=>", text):
            if m.group() == "{":
                head = text[:m.start()].rstrip()
                head = re.sub(r"\s+where\s+[^()]*$", "", head)
                name = None
                if head.endswith(")"):
                    level, j = 0, len(head) - 1
                    while j >= 0:
                        level += (head[j] == ")") - (head[j] == "(")
                        if level == 0:
                            break
                        j -= 1
                    name = re.search(r"([A-Za-z_]\w*)\s*(<[^<>()]*>)?\s*$", head[:j])
                stack.append((line(name.start(1)) if name else None))
            elif m.group() == "}":
                if stack and (first := stack.pop()) is not None:
                    yield [rel, first, line(m.start())]
            else:
                head = text[:m.start()].rstrip()
                if head.endswith(")"):
                    level, j = 0, len(head) - 1
                    while j >= 0:
                        level += (head[j] == ")") - (head[j] == "(")
                        if level == 0:
                            break
                        j -= 1
                    name = re.search(r"([A-Za-z_]\w*)\s*(<[^<>()]*>)?\s*$", head[:j])
                    end = text.find(";", m.end())
                    if name and end > 0:
                        yield [rel, line(name.start(1)), line(end)]


if __name__ == "__main__":
    print(json.dumps(list({"python": python, "c": c, "csharp": csharp}[sys.argv[1]](Path(sys.argv[2]).resolve())), separators=(",", ":")))
