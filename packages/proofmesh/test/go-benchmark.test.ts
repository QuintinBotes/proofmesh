import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ROOT, tmpDir } from './helpers.js'

const script = path.join(ROOT, 'bench/graph-bench/go-truth.py')
function normalize(documents: unknown[]) {
  const load = "import json, runpy, sys; normalize=runpy.run_path(sys.argv[1])['fact_lines']; print(json.dumps(normalize(json.load(sys.stdin))))"
  return spawnSync('python3', ['-c', load, script], { input: JSON.stringify({ documents }), encoding: 'utf8' })
}

describe('FR3001 Go compiler observations for the language benchmark', () => {
  it('preserves location, repeated occurrences, role bits and relationship flags across producer order changes', () => {
    const site = { symbol: 'local 1', symbol_roles: 1, range: [1, 3, 7], enclosing_range: [0, 0, 2, 0] }
    const use = { ...site, symbol_roles: 0, range: [2, 3, 7] }
    const link = { symbol: 'pkg Interface#', is_implementation: true }
    const first = { relative_path: 'a.go', position_encoding: 1, occurrences: [site, use, use], symbols: [{ symbol: 'local 1', kind: 9, display_name: 'x', relationships: [link] }] }
    const other = { relative_path: 'b.go', occurrences: [site] }
    const a = normalize([first, other]), b = normalize([other, { ...first, occurrences: [use, use, site] }])
    expect(a.status, a.stderr).toBe(0)
    expect(b.stdout).toBe(a.stdout)
    const facts = (JSON.parse(a.stdout) as string[]).map(line => JSON.parse(line))
    expect(facts).toHaveLength(6)
    expect(facts).toContainEqual(['relationship', 'a.go', 'local 1', link])
    expect(facts).toContainEqual(['site', 'a.go', 1, 'local 1', 1, [1, 3, 7], [0, 0, 2, 0]])
    expect(facts).toContainEqual(['site', 'b.go', 0, 'local 1', 1, [1, 3, 7], [0, 0, 2, 0]])
  })

  it('refuses an empty index or a named occurrence without a range', () => {
    expect(normalize([]).status).not.toBe(0)
    expect(normalize([{ relative_path: 'broken.go', occurrences: [{ diagnostics: [{ severity: 1, message: 'unknown package' }] }] }]).stderr).toContain('Compiler error in broken.go')
    expect(normalize([{ relative_path: 'a.go', occurrences: [{ symbol: 'local 1' }] }]).stderr).toContain('Missing location')
  })
})

describe('FR3018 Go caller scores retain scoped occurrences, attribution and tier', () => {
  const scorer = path.join(ROOT, 'bench/graph-bench/go_callers.py')
  const python = (body: string, input: unknown) => spawnSync('python3', ['-B', '-c',
    "import json, runpy, sys\nfrom collections import Counter\nmodule = runpy.run_path(sys.argv[1])\ndata = json.load(sys.stdin)\n" + body, scorer],
  { input: JSON.stringify(input), encoding: 'utf8' })

  it('matches compiler spans to the reviewed caller, excluding cache paths and reporting files outside the build', () => {
    const facts = [
      ['symbol', 'p.go', 'caller', 17, 'caller'],
      ['symbol', 'p.go', 'target', 17, 'target'],
      ['site', 'p.go', 1, 'caller', 1, [2, 5, 11], { MultiLineEnclosingRange: { start_line: 2, end_line: 6, end_character: 1 } }],
      ['site', 'p.go', 1, 'target', 8, { SingleLineRange: { line: 4, start_character: 4, end_character: 10 } }, null],
      ['site', '../cache/gen', 1, 'target', 8, [0, 4, 10], null],
    ]
    const command = "scope, docs, truth, _ = module['truth'](data, {'p.go','win.go'}, {'Q1': {'class': 'callers', 'symbol': 'target'}}, {'Q1': [{'path':'p.go','caller_line':3,'call_lines':[5]}]})\nprint(json.dumps([scope, sorted(docs), list(truth['Q1']['sites'].elements())]))"
    const result = python(command, facts)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([{ compiler_documents: 2, tracked_documents: 1, outside_documents: ['../cache/gen'], outside_facts: 1, unindexed_files: ['win.go'], references_outside_any_callable: 0 }, ['p.go'], [['p.go', 3, 'p.go', 5]]])
    expect(python(command, [...facts, facts[3]]).stderr).toContain('compiler/review disagreement')
  })

  it('penalizes duplicate sites and incorrect callers, keeps empty precision undefined, and rejects mixed-tier rows', () => {
    const row = (path: string, owner: number, line: number) => ({ origin: 'syntax', basis: 'inferred', other: { path, start_line: owner }, site: { path, start_line: line } })
    const command = "print(json.dumps(module['grade'](Counter({('a.go',1,'a.go',3): 1, ('a.go',1,'a.go',4): 1}), {'rows':data,'bytes':120,'ms':1,'snapshot':'snap_a'}, {'a.go'}, 'syntax')))"
    const result = python(command, [row('a.go', 1, 3), row('a.go', 1, 3), row('a.go', 2, 4), row('win.go', 1, 3)])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ callers: { hits: 1, reported: 2, expected: 1 }, sites: { hits: 1, reported: 3, expected: 2 }, cited_rows: 3, outside_rows: 1 })
    expect(JSON.parse(python(command, []).stdout).sites).toMatchObject({ precision: null, recall: 0 })
    expect(python(command, [{ ...row('a.go', 1, 3), basis: 'observed' }]).stderr).toContain('unexpected relationship origin or basis')
  })
})

describe('FR3032 compiler truth for the graph question classes', () => {
  const scorer = path.join(ROOT, 'bench/graph-bench/scip_truth.py')
  const def = (file: string, name: string, line: number, end: number) => ['site', file, 0, name, 1, [line, 4, 9], [line, 0, end, 1]]
  const use = (file: string, name: string, line: number) => ['site', file, 0, name, 0, [line, 8, 12], null]
  const symbol = (file: string, name: string, kind: number) => ['symbol', file, name, kind, name]
  const rows = [
    symbol('a.java', 'A#', 7), symbol('b.java', 'B#', 7), symbol('a.java', 'A#f().', 26), symbol('b.java', 'B#g().', 26),
    symbol('src/test/t.java', 'T#test().', 26), symbol('b.java', 'local 1', 26), symbol('c.java', 'local 1', 26),
    ['relationship', 'b.java', 'B#', { symbol: 'A#', is_implementation: true }],
    def('a.java', 'A#', 0, 9), def('a.java', 'A#f().', 2, 4), def('b.java', 'B#', 0, 9), def('b.java', 'B#g().', 3, 8),
    def('src/test/t.java', 'T#test().', 1, 5), def('b.java', 'local 1', 5, 7), def('c.java', 'local 1', 5, 7),
    use('b.java', 'A#', 1), use('src/test/t.java', 'B#', 0), use('b.java', 'A#f().', 4), use('b.java', 'A#f().', 6), use('c.java', 'A#f().', 6),
    use('src/test/t.java', 'B#g().', 3),
  ]
  const imports: Record<string, string> = { 'b.java:2': 'import a.A;', 'src/test/t.java:1': 'import b.B;' }

  it('derives every class from one index, keeping a document-local symbol apart from its namesake', () => {
    const body = `from scip_truth import Facts, derive
facts = Facts(json.load(sys.stdin), {'a.java', 'b.java', 'c.java', 'src/test/t.java'}, lambda path, line: ${JSON.stringify(imports)}.get(f'{path}:{line}', ''))
ask = lambda **q: derive(facts, q)
print(json.dumps({
  'callers': sorted(map(list, ask(**{'class': 'callers', 'symbol': 'A#f().'})['sites'])),
  'implementers': sorted(ask(**{'class': 'implementers', 'symbol': 'A#'})['items']),
  'users': sorted(ask(**{'class': 'type_users', 'symbol': 'A#'})['items']),
  'importers': sorted(ask(**{'class': 'importers', 'path': 'a.java'})['items']),
  'dependents': sorted(ask(**{'class': 'dependents', 'path': 'a.java'})['items']),
  'tests': sorted(ask(**{'class': 'tests', 'symbol': 'A#f().'})['items']),
  'reach': sorted(ask(**{'class': 'callers3', 'symbol': 'A#f().'})['items']),
  'path': ask(**{'class': 'path', 'from': 'T#test().', 'symbol': 'A#f().'})['shortest'],
  'roots': sorted(ask(**{'class': 'roots', 'prefix': ''})['items']),
}))`
    const result = spawnSync('python3', ['-B', '-c', `import json, sys\nsys.path.insert(0, ${JSON.stringify(path.dirname(scorer))})\n${body}`], { input: JSON.stringify(rows), encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      callers: [['b.java', 4, 'b.java', 5], ['b.java', 6, 'b.java', 7], ['c.java', 6, 'c.java', 7]],
      implementers: [['b.java', 1]], users: ['b.java'], importers: ['b.java'], dependents: ['b.java', 'src/test/t.java'],
      tests: [['src/test/t.java', 2]], reach: [['b.java', 4], ['b.java', 6], ['c.java', 6], ['src/test/t.java', 2]], path: 2,
      roots: ['c.java', 'src/test/t.java'],
    })
  })
})

describe('FR3037 compiler truth for Python, Ruby, C and Rust from producers that omit kinds and enclosing ranges', () => {
  const dir = path.join(ROOT, 'bench/graph-bench')
  const py = (body: string, input: unknown = {}) => spawnSync('python3', ['-B', '-c', `import json, runpy, sys\nsys.path.insert(0, ${JSON.stringify(dir)})\n${body}`], { input: JSON.stringify(input), encoding: 'utf8' })

  it('prints the last line of each Python function and each C function body, ignoring braces in strings, comments and preprocessor lines', () => {
    const root = tmpDir('pm-extents-')
    fs.writeFileSync(path.join(root, 'a.py'), 'def f():\n    return 1\n\nclass A:\n    async def g(self):\n        x = 1\n        return x\n')
    fs.writeFileSync(path.join(root, 'a.c'), '#define OPEN {\nstatic const char *s = "}";\nint add(int a,\n        int b)\n{\n  /* } */\n  if (a) { return b; }\n  return a + b;\n}\nstruct p { int x; };\nint two(void) { return 2; }\n')
    const rows = (lang: string) => JSON.parse(spawnSync('python3', ['-I', path.join(dir, 'extents.py'), lang, root], { encoding: 'utf8' }).stdout)
    expect(rows('python')).toEqual([['a.py', 1, 2], ['a.py', 5, 7]])
    expect(rows('c')).toEqual([['a.c', 3, 9], ['a.c', 11, 11]])
  })

  it('infers a callable from a symbol ending `).`, takes its body from the extents, and keeps only internal references when asked', () => {
    const doc = {
      relative_path: 'a.c',
      occurrences: [
        { symbol: 'cxx . . $ f(1).', symbol_roles: 1, range: [2, 4, 5] }, { symbol: 'cxx . . $ g(2).', range: [3, 2, 3] },
        { symbol: 'cxx . . $ size_t#', range: [1, 0, 6] }, { symbol: 'cxx . . $ `<file>/b.h`/', range: [0, 0, 5] },
      ],
      symbols: [{ symbol: 'cxx . . $ f(1).' }],
    }
    const out = py(`fact_lines = runpy.run_path(${JSON.stringify(path.join(dir, 'go-truth.py'))})['fact_lines']\nprint(json.dumps(fact_lines(json.load(sys.stdin), [['a.c', 3, 6]], True, True)))\n`, { documents: [doc] })
    expect(out.status, out.stderr).toBe(0)
    const facts = (JSON.parse(out.stdout) as string[]).map((l) => JSON.parse(l))
    expect(facts).toContainEqual(['symbol', 'a.c', 'cxx . . $ f(1).', 17, ''])
    expect(facts).toContainEqual(['site', 'a.c', 0, 'cxx . . $ f(1).', 1, [2, 4, 5], [2, 0, 6, 0]])
    expect(facts.filter((f) => f[0] === 'site').map((f) => f[3]).sort()).toEqual(['cxx . . $ `<file>/b.h`/', 'cxx . . $ f(1).'])
  })

  it('FR3153 reads a Python class named in the base list of a header as implementing it, where scip-python wrote no relationship', () => {
    const def = (name: string, line: number) => ['site', 'a.py', 0, name, 1, [line, 6, 7], null]
    const ref = (name: string, line: number, col: number) => ['site', 'a.py', 0, name, 8, [line, col, col + 4], null]
    const lines: Record<string, string> = { 'a.py:1': 'class Base:', 'a.py:2': 'class Kept(Base):', 'a.py:3': 'class Lost(', 'a.py:4': '    Other, Base,', 'a.py:5': '):', 'a.py:6': 'class Meta(metaclass=Base):', 'a.py:7': 'class Generic(Other[Base]):', 'a.py:8': 'class Other:' }
    const rows = [def('P/Base#', 0), def('P/Kept#', 1), def('P/Lost#', 2), def('P/Meta#', 5), def('P/Generic#', 6), def('P/Other#', 7),
      ref('P/Base#', 1, 11), ref('P/Other#', 3, 4), ref('P/Base#', 3, 11), ref('P/Base#', 5, 21), ref('P/Other#', 6, 14), ref('P/Base#', 6, 20),
      ['relationship', 'a.py', 'P/Kept#', { symbol: 'P/Base#', is_implementation: true }]]
    const out = py(`from scip_truth import Facts, derive\nlines = ${JSON.stringify(lines)}\nf = Facts(json.load(sys.stdin), {'a.py'}, lambda p, n: lines.get(f'{p}:{n}', ''), {'implements': 'python'})\nprint(json.dumps(sorted(derive(f, {'class': 'implementers', 'symbol': 'P/Base#'})['items'])))\n`, rows)
    expect(out.status, out.stderr).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual([['a.py', 2], ['a.py', 3]])
  })

  it('resolves imports to files for Python and Rust statements that span lines, and an #include for C, as the profile says', () => {
    const def = (file: string, name: string) => ['site', file, 0, name, 1, [0, 0, 1], null]
    const use = (file: string, name: string, line: number) => ['site', file, 0, name, 0, [line, 0, 1], null]
    const lines: Record<string, string> = { 'a.py:1': 'from .b import (', 'a.py:2': '    thing,', 'a.py:3': ')', 'a.py:4': 'thing()', 'a.rs:1': 'use crate::b::{', 'a.rs:2': '    Thing,', 'a.rs:3': '};', 'a.rs:4': 'Thing::new();', 'a.c:1': '#include "b.h"' }
    const imports = (rows: unknown[], profile: unknown, tracked: string[]) => JSON.parse(py(`from scip_truth import Facts\nlines = ${JSON.stringify(lines)}\nf = Facts(json.load(sys.stdin), set(${JSON.stringify(tracked)}), lambda p, n: lines.get(f'{p}:{n}', ''), ${JSON.stringify(profile)})\nprint(json.dumps({k: sorted(v) for k, v in f.imports.items()}))\n`, rows).stdout)
    expect(imports([def('b.py', 'P/thing().'), use('a.py', 'P/thing().', 0), use('a.py', 'P/thing().', 1), use('a.py', 'P/thing().', 3)], { imports: 'python' }, ['a.py', 'b.py'])).toEqual({ 'a.py': ['b.py'] })
    expect(imports([def('b.rs', 'C/Thing#'), use('a.rs', 'C/Thing#', 1), use('a.rs', 'C/Thing#', 3)], { imports: 'rust' }, ['a.rs', 'b.rs'])).toEqual({ 'a.rs': ['b.rs'] })
    expect(imports([def('b.rs', 'C/Thing#'), use('a.rs', 'C/Thing#', 3)], { imports: 'rust' }, ['a.rs', 'b.rs'])).toEqual({})
    expect(imports([def('b.h', 'x'), use('a.c', 'cxx . . $ `<file>/b.h`/', 0)], { imports: 'c' }, ['a.c', 'b.h'])).toEqual({ 'a.c': ['b.h'] })
    expect(imports([use('a.c', 'cxx . . $ `<file>/b.h`/', 0)], { imports: 'none' }, ['a.c', 'b.h'])).toEqual({})
  })
})

describe('FR3038 C# truth extents and the syntax tier structure figures of every committed result', () => {
  const dir = path.join(ROOT, 'bench/graph-bench')
  const py = (body: string, input: unknown = {}) => spawnSync('python3', ['-B', '-c', `import json, sys\nsys.path.insert(0, ${JSON.stringify(dir)})\n${body}`], { input: JSON.stringify(input), encoding: 'utf8' })
  it('FR3062 a cross-module edge is a use of another module with no import of it; a transitive include, and a build project that holds both files, are declared', () => {
    const edge = (type: string, path: string, line: number, target: string, extra: Record<string, string> = {}) => ({ type, path, line: String(line), source: `file:${path}`, target: `symbol:${target}#x`, candidate_keys: '[]', ...extra })
    const edges = [
      edge('imports', 'a.c', 1, 'b/b.h'), edge('imports', 'b/b.h', 1, 'c/c.h'), edge('calls', 'a.c', 5, 'c/c.c'), edge('calls', 'a.c', 6, 'd/d.c'),
      { type: 'contains', path: 'pom.xml', line: '1', source: 'symbol:pom.xml#p#project', target: 'symbol:src/main/A.java#m#module', candidate_keys: '[]' },
      { type: 'contains', path: 'pom.xml', line: '1', source: 'symbol:pom.xml#p#project', target: 'symbol:src/test/T.java#m#module', candidate_keys: '[]' },
      edge('calls', 'src/test/T.java', 3, 'src/main/A.java'),
    ]
    const crossing = (visibility: string) => JSON.parse(py(`from go_callers import cross_module\nprint(json.dumps(cross_module(json.load(sys.stdin), ${JSON.stringify(visibility)})))`, edges).stdout)
    // Imported b/ declares b/ only; c/c.c is reached through b.h's include only when the language is transitive.
    expect(crossing('import')).toEqual([['a.c', 5, 'c/c.c'], ['a.c', 6, 'd/d.c'], ['src/test/T.java', 3, 'src/main/A.java']])
    expect(crossing('transitive')).toEqual([['a.c', 6, 'd/d.c'], ['src/test/T.java', 3, 'src/main/A.java']])
    expect(crossing('project')).toEqual([['a.c', 5, 'c/c.c'], ['a.c', 6, 'd/d.c']])
  })

  it('prints the last line of a C# method body and of an expression-bodied member, ignoring braces in strings and comments', () => {
    const root = tmpDir('pm-extents-cs-')
    fs.writeFileSync(path.join(root, 'A.cs'), 'class A\n{\n    string s = "}";\n    void F(int x)\n    {\n        // }\n        if (x > 0) { x++; }\n    }\n    int G(int x) => x +\n        1;\n}\n')
    const rows = JSON.parse(spawnSync('python3', ['-I', path.join(dir, 'extents.py'), 'csharp', root], { encoding: 'utf8' }).stdout)
    expect(rows).toContainEqual(['A.cs', 4, 8])
    expect(rows).toContainEqual(['A.cs', 9, 10])
  })

  it('every committed result scores the syntax tier symbols and cross-module edges, and every language has a 30-row sample', () => {
    for (const l of ['go', 'java', 'python', 'ruby', 'c', 'rust', 'php', 'csharp']) {
      const r = JSON.parse(fs.readFileSync(path.join(dir, 'results', `${l}.json`), 'utf8'))
      expect(r.tiers.syntax.symbols, l).toMatchObject({ expected: expect.any(Number), hits: expect.any(Number) })
      expect(r.tiers.syntax.cross_module_edges, l).toEqual(expect.any(Number))
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'reviewed', `${l}-sample.json`), 'utf8')).rows, l).toHaveLength(30)
    }
  })
})

describe('FR3306 the C# truth counts what scip-dotnet merges: same-named types, and the overloads a generic instance is reported on', () => {
  const dir = path.join(ROOT, 'bench/graph-bench')
  const py = (body: string, input: unknown) => spawnSync('python3', ['-B', '-c', `import json, sys\nsys.path.insert(0, ${JSON.stringify(dir)})\n${body}`], { input: JSON.stringify(input), encoding: 'utf8' })
  const def = (file: string, name: string, line: number, end: number) => ['site', file, 0, name, 1, [line, 4, 9], [line, 0, end, 1]]
  const use = (file: string, name: string, line: number) => ['site', file, 0, name, 0, [line, 8, 12], null]
  const symbol = (file: string, name: string, kind: number) => ['symbol', file, name, kind, name]
  // `T/Beh#` names the types of two namespaces that end in T: one symbol, declared in both files. `P#Publish().` has the calls of both overloads, `Publish(+1).` none.
  const rows = [
    symbol('a.cs', 'I#', 7), symbol('a.cs', 'T/Beh#', 7), symbol('b.cs', 'T/Beh#', 7), symbol('a.cs', 'P#Publish().', 26), symbol('a.cs', 'P#Publish(+1).', 26), symbol('a.cs', 'U#Run().', 26),
    ['relationship', 'a.cs', 'T/Beh#', { symbol: 'I#', is_implementation: true }],
    def('a.cs', 'I#', 0, 1), def('a.cs', 'T/Beh#', 3, 4), def('b.cs', 'T/Beh#', 5, 6), def('a.cs', 'P#Publish().', 8, 8), def('a.cs', 'P#Publish(+1).', 9, 9), def('a.cs', 'U#Run().', 11, 14),
    use('a.cs', 'P#Publish().', 12), use('a.cs', 'P#Publish().', 13),
  ]
  const run = (profile: object) => py(`from scip_truth import Facts, derive\nfacts = Facts(json.load(sys.stdin), {'a.cs', 'b.cs'}, lambda p, n: '', ${JSON.stringify(profile)})\nprint(json.dumps({'implementers': sorted(derive(facts, {'class': 'implementers', 'symbol': 'I#'})['items']), 'callers': sorted(map(list, derive(facts, {'class': 'callers', 'symbol': 'P#Publish(+1).', 'overloads': ['P#Publish().']})['sites']))}))`, rows)

  it('FR3306 each declaration of an implementing symbol is an implementer under declarations: all, and only its first one otherwise', () => {
    const all = run({ declarations: 'all' }), first = run({})
    expect(all.status, all.stderr).toBe(0)
    expect(JSON.parse(all.stdout).implementers).toEqual([['a.cs', 4], ['b.cs', 6]])
    expect(JSON.parse(first.stdout).implementers).toEqual([['a.cs', 4]])
  })

  it('FR3306 the callers of a method are those of every overload the question names, so calls the index put on the other overload still count', () => {
    expect(JSON.parse(run({}).stdout).callers).toEqual([['a.cs', 12, 'a.cs', 13], ['a.cs', 12, 'a.cs', 14]])
  })
})
