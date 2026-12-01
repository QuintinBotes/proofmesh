import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, rows, ROOT, withSnapshot } from './helpers.js'

/** The symbols of a throwaway repository as name, kind and line, and its syntax-tier call rows with the names they bind to. */
async function index(files: Record<string, string>) {
  const { dataDir } = await indexedRepo(files)
  return withSnapshot(dataDir, (db) => ({
    symbols: db.prepare('select s.name, s.kind, s.start_line as line, f.path, s.detail from symbol s join file f on f.id = s.file_id order by f.path, s.start_line, s.start_byte').all() as Array<{ name: string; kind: string; line: number; path: string; detail: string | null }>,
    calls: rows(db, 'calls').filter((r) => r.origin === 'syntax'),
    // A require has a file, not a symbol, for its source, which rows() does not join.
    imports: (db.prepare("select a.resolution, a.detail, f.path from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'imports' and a.origin = 'syntax'").all() as Array<{ resolution: string; detail: string; path: string }>).map((i) => ({ ...i, detail: JSON.parse(i.detail) as Record<string, string> })),
  }))
}
const call = (calls: Awaited<ReturnType<typeof index>>['calls'], file: string, line: number, callee: string) => calls.find((c) => c.path === file && c.line === line && c.detail?.callee === callee)

describe('FR3070 Java: constructors are symbols, and a variable whose declaration writes its type calls the methods of that type', () => {
  const files = {
    'p/Names.java': 'package p;\n\npublic class Names {\n    public Names() {\n    }\n\n    public String newName(String s) {\n        return s;\n    }\n\n    public String newName(String s, int tag) {\n        return s;\n    }\n}\n',
    'p/Plain.java': 'package p;\n\nclass Plain {\n    @Deprecated\n    void run() {\n    }\n\n    enum Mode {\n        A\n    }\n}\n',
    'p/Documented.java': 'package p;\n\n/** The class, not its default constructor. */\npublic class Documented {\n}\n',
    'p/Marker.java': 'package p;\n\n@interface Marker {\n    String value() default "";\n}\n',
    'p/Base.java': 'package p;\n\nclass Base {\n    Names inherited;\n}\n',
    'p/Use.java': [
      'package p;', '', 'class Use extends Base {', '    private Names field;', '',
      '    void go(Names param) {', '        Names local = new Names();', '        local.newName("a");', '        param.newName("b");', '        field.newName("c");',
      '        this.field.newName("d");', '        var inferred = new Names();', '        inferred.newName("e");', '        inherited.newName("f");', '        for (Names each : java.util.List.<Names>of()) {', '            each.newName("g");', '        }', '    }', '}', '',
    ].join('\n'),
  }

  it('declares each explicit constructor, the default constructor of a class or enum with none, and an annotation type element as a method, at the line a compiler declares it', async () => {
    const { symbols } = await index(files)
    const at = (path: string) => symbols.filter((s) => s.path === path).map((s) => [s.name, s.kind, s.line])
    expect(at('p/Names.java')).toContainEqual(['Names', 'constructor', 4])
    // Plain and its nested enum declare none: each gets the default constructor, at the name; the annotated method stays at its first line.
    expect(at('p/Plain.java')).toEqual(expect.arrayContaining([['Plain', 'constructor', 3], ['Mode', 'constructor', 8], ['run', 'method', 4]]))
    expect(at('p/Marker.java')).toContainEqual(['value', 'method', 4])
    expect(at('p/Names.java').filter(([n, k]) => n === 'Names' && k === 'constructor')).toHaveLength(1)
    // The comment above the class documents the class, and the constructor the compiler adds documents nothing.
    const documented = (kind: string) => symbols.find((s) => s.path === 'p/Documented.java' && s.kind === kind)!
    expect(documented('class').detail).toContain('"doc"')
    expect(documented('constructor').detail ?? '').not.toContain('"doc"')
  }, 240000)

  it('binds x.m() to the methods of the type a local, a parameter, a field, this.field or a loop variable is declared as, and leaves var and an inherited field alone', async () => {
    const { calls } = await index(files)
    const bound = (line: number) => call(calls, 'p/Use.java', line, 'newName')
    for (const line of [8, 9, 10, 11, 16]) expect(bound(line), `line ${line}`).toMatchObject({ resolution: 'ambiguous', detail: { rule: 'java_declared_type' } })
    expect(bound(8)!.candidates).toEqual(['p.Names.newName(String)@p/Names.java', 'p.Names.newName(String,int)@p/Names.java'])
    // `var` writes no type, and the field of a supertype is declared elsewhere: neither binds.
    expect(bound(13)).toMatchObject({ resolution: 'unresolved', reason: 'outside_capability' })
    expect(bound(14)).toMatchObject({ resolution: 'unresolved', reason: 'outside_capability' })
  }, 240000)
})

describe('FR3071 Rust: a path handed on as a value is a call site of its function, and a name a module has through its own use leads where the use does', () => {
  it('binds .map(Bucket::refs) through super:: and a use the parent module holds, and takes no variant or constant for a function', async () => {
    const { calls } = await index({
      'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n',
      'src/lib.rs': 'mod map;\n\npub struct Bucket {\n    pub key: u32,\n}\n\nimpl Bucket {\n    pub fn refs(&self) -> u32 {\n        self.key\n    }\n}\n',
      'src/map.rs': 'use crate::Bucket;\n\nmod iter;\n',
      'src/map/iter.rs': 'use super::Bucket;\n\npub fn all(v: Vec<Bucket>) -> Vec<u32> {\n    v.iter().map(Bucket::refs).collect()\n}\n\npub fn some(v: Option<u32>) -> Option<Option<u32>> {\n    v.map(Option::Some)\n}\n',
    })
    expect(call(calls, 'src/map/iter.rs', 4, 'refs')).toMatchObject({ resolution: 'candidate', detail: { form: 'value', qualifier: 'Bucket', rule: 'rust_path' }, candidates: ['src/lib:Bucket.refs@src/lib.rs'] })
    // `Some` is CamelCase: a variant, not a function, so the path is no call site.
    expect(call(calls, 'src/map/iter.rs', 8, 'Some')).toBeUndefined()
  }, 240000)
})

describe('FR3072 Ruby: an identifier that is no variable is a call, attr methods are symbols, autoload requires, and x = C.new types its receiver', () => {
  const files = {
    'lib/app.rb': "require_relative 'app/base'\n",
    'lib/app/base.rb': ['module App', '  class Base', '    attr_reader :app, :options', '', '    def initialize(app, options = {})', '      @options = options', '    end', '  end', '', '  class Stream', '    def each', '      yield 1', '    end', '  end', 'end', ''].join('\n'),
    'lib/app/child.rb': ['require_relative "../app"', '', 'module App', '  class Child < Base', '    def go(env)', '      options', '      taken = options', '      taken', '      env', '    end', '', '    def shadow(options)', '      options', '    end', '  end', 'end', ''].join('\n'),
    'lib/lazy.rb': "module Lazy\n  autoload :Thing, 'lazy/thing'\nend\n",
    'lib/lazy/thing.rb': 'module Lazy\n  class Thing\n  end\nend\n',
    'test/stream_test.rb': ['require_relative "../lib/app"', '', 'class StreamTest', '  Stream = App::Stream', '', '  def test_each', '    stream = Stream.new', '    stream.each { |x| x }', '    other = stream', '    other.each { |x| x }', '  end', 'end', ''].join('\n'),
  }

  it('declares each symbol an attr_reader names, as a method at that symbol', async () => {
    const { symbols } = await index(files)
    expect(symbols.filter((s) => s.path === 'lib/app/base.rb' && s.kind === 'method').map((s) => [s.name, s.line])).toEqual(expect.arrayContaining([['app', 3], ['options', 3], ['initialize', 5]]))
  }, 240000)

  it('binds a bare options to the attr_reader of the superclass, and no variable of that name: a parameter or an earlier assignment hides it', async () => {
    const { calls } = await index(files)
    expect(call(calls, 'lib/app/child.rb', 6, 'options')).toMatchObject({ resolution: 'candidate', detail: { rule: 'ruby_inherited' }, candidates: ['lib/app/base:App.Base.options@lib/app/base.rb'] })
    expect(call(calls, 'lib/app/child.rb', 7, 'options')).toMatchObject({ resolution: 'candidate' })
    // `taken` is assigned on line 7 and `env` is a parameter: variables, never calls. `options` of `shadow` is its parameter.
    expect(call(calls, 'lib/app/child.rb', 8, 'taken')).toBeUndefined()
    expect(call(calls, 'lib/app/child.rb', 9, 'env')).toBeUndefined()
    expect(call(calls, 'lib/app/child.rb', 13, 'options')).toBeUndefined()
  }, 240000)

  it('binds stream.each to Stream#each through the alias Stream = App::Stream when stream is last assigned Stream.new, and not other = stream', async () => {
    const { calls } = await index(files)
    expect(call(calls, 'test/stream_test.rb', 8, 'each')).toMatchObject({ resolution: 'candidate', detail: { rule: 'ruby_new_receiver', receiver_type: 'Stream' }, candidates: ['lib/app/base:App.Stream.each@lib/app/base.rb'] })
    expect(call(calls, 'test/stream_test.rb', 10, 'each')).toMatchObject({ resolution: 'unresolved' })
  }, 240000)

  it('reads autoload :Thing, "lazy/thing" as a require of that file', async () => {
    const { imports } = await index(files)
    const autoload = imports.find((i) => i.path === 'lib/lazy.rb')
    expect(autoload).toMatchObject({ resolution: 'candidate', detail: { module: 'lazy/thing' } })
  }, 240000)
})

describe('FR3073 C: a function whose return type is followed by a macro the grammar cannot read is still a symbol', () => {
  it('declares main in `int CJSON_CDECL main(void)` and treats its body as a definition', async () => {
    const { symbols, calls } = await index({ 'main.c': '#define CJSON_CDECL\nstatic int helper(void)\n{\n    return 1;\n}\n\nint CJSON_CDECL main(void)\n{\n    return helper();\n}\n' })
    expect(symbols.filter((s) => s.kind === 'function').map((s) => [s.name, s.line])).toEqual(expect.arrayContaining([['helper', 2], ['main', 7]]))
    expect(call(calls, 'main.c', 9, 'helper')).toMatchObject({ resolution: 'candidate', detail: { rule: 'c_same_file' } })
  }, 240000)
})

describe('FR3074 benchmark scope: what the syntax tier names is scored against the compiler callables that it can be compared with', () => {
  it('matches a symbol to the first declaration in its span, and leaves out an example block the compiler does not declare, a prototype, a macro_rules item and code the compiler never read', () => {
    const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'bench/graph-bench'))})
from go_callers import symbol_scope
class Facts:
    kind = {'a().': 17, 'k().': 17}
    # a is declared at line 2 (its symbol starts at the annotation on line 1) and k at line 1; the other files hold one occurrence that declares nothing.
    sites = [(None, 'a.rb', 0, 'a().', 1, [1, 4, 5], None), (None, 'k.rb', 0, 'k().', 1, [0, 3, 4], None),
             (None, 'p.rb', 0, 'z', 0, [0, 0, 5], None), (None, 'm.rb', 0, 'z', 0, [0, 0, 5], None), (None, 'e.rb', 0, 'z', 0, [0, 0, 2], None)]
files = {'a.rb': b'@Override\\ndef a\\n', 'k.rb': b'it "y" do\\nend\\n', 'p.rb': b'proto;\\n', 'm.rb': b'macro_rules! m {}\\n', 'e.rb': b'it "x" do\\nend\\n', 'n.rb': b'gone\\n'}
rows = [('a.rb', 'a', 1, 2, 0, 15), ('k.rb', 'it "y"', 1, 2, 0, 9), ('p.rb', 'proto', 1, 1, 0, 5), ('m.rb', 'm', 1, 1, 0, 17), ('e.rb', 'it "x"', 1, 2, 0, 9), ('n.rb', 'gone', 5, 6, 0, 4)]
got, left = symbol_scope(rows, lambda p: files[p], Facts(), set(files))
print(json.dumps({'got': sorted(got), 'left': left}))
`
    const r = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(JSON.parse(r.stdout)).toEqual({ got: [['a.rb', 2], ['k.rb', 1]], left: { declarations_without_body: 1, macro_rules: 1, named_examples: 1, not_compiled: 1 } })
  })
})
