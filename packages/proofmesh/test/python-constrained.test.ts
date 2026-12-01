import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { constrain, RESOLUTION_VERSION, type Sym } from '../src/indexer/constrained/index.js'
import type { AnalyzeResponse } from '../src/core/generated.js'
import { cli, rows, tmpDir, withSnapshot, type Row } from './helpers.js'

// FR6300 to FR6305: with Pyright off, the syntax tier binds a Python name by the rules of the language, and records the types a file names.
const FILES: Record<string, string> = {
  'src/app/__init__.py': `from .core import Engine as Engine
from .util import shout
`,
  'src/app/types.py': `class Kind:
    def label(self):
        return "k"


class Port:
    def open(self):
        return 1

    def close(self):
        return 2
`,
  'src/app/util.py': `def shout(text):
    return text


def quiet():
    return None
`,
  'src/app/core.py': `import typing as t

from . import util
from .types import Kind, Port


class Helper:
    def run(self):
        util.quiet()


class Engine:
    kind: "Kind"

    def __init__(self, port: Port, opt: t.Optional[Kind] = None) -> None:
        self.port = port
        self.helper = Helper()
        self.kind = Kind()
        self.other = something()

    def start(self):
        self.port.open()
        self.helper.run()
        self.kind.label()
        self.other.run()
        self.stop()
        util.shout("a")

    def stop(self):
        pass

    @t.overload
    def tune(self, x: int) -> int: ...

    @t.overload
    def tune(self, x: str) -> str: ...

    def tune(self, x):
        return self.stop()


class Turbo(Engine):
    def start(self):
        super().start()
        self.stop()
        self.tune(1)
`,
  'tests/test_app.py': `import app
import app.types
from app import Engine, shout
from app.types import Port as Pt


def test_names(runner):
    engine = Engine(Pt())
    engine.start()
    app.shout("x")
    shout("y")
    app.core.Turbo(Pt()).stop()
    app.types.Port().close()
    runner.start()


def test_annotated(e: Engine, p: "Pt"):
    e.stop()
    p.close()


def test_shadowed(shout, thing):
    shout()
    thing.start()
    local = thing.make()
    local.stop()


def test_reassigned():
    engine = Engine(Pt())
    engine = None
    engine.stop()
    other = Pt()
    other.open()
    other = unknown()
    other.close()
`,
}

type Call = { callee: string; resolution: string; rule?: string; candidates: string[]; from: string; origin: string }
let calls: Call[] = []
let heritage: Row[] = []
let refs: Row[] = []
let symbols: Array<{ name: string; qualified_name: string; start_line: number; end_line: number }> = []

beforeAll(() => {
  const repo = tmpDir('pm-py-constrained-'), d = tmpDir()
  for (const [file, text] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }
  for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args], { PROOFMESH_PYRIGHT: 'off' }); expect(r.status, r.stderr).toBe(0) }
  withSnapshot(d, (db) => {
    calls = rows(db, 'calls').map((r) => ({ callee: r.detail!.callee!, resolution: r.resolution, ...(r.detail!.rule ? { rule: r.detail!.rule } : {}), candidates: r.candidates, from: r.from, origin: r.origin }))
    heritage = rows(db, 'inherits')
    refs = rows(db, 'references')
    symbols = db.prepare("select name, qualified_name, start_line, end_line from symbol where kind in ('function', 'method')").all() as typeof symbols
  })
}, 240000)

const at = (callee: string, from: string, nth = 0): Call => {
  const found = calls.filter((c) => c.callee === callee && c.from.endsWith(from))
  expect(found.length, `${callee} in ${from}`).toBeGreaterThan(nth)
  return found[nth]!
}
const one = (rule: string, target: string) => ({ resolution: 'candidate', rule, candidates: [target], origin: 'syntax' })

describe('FR6300 a name binds through the imports the file writes, module aliases and re-exports included', () => {
  it('FR6300 `from app import shout` and `app.shout()` both reach util.shout through the package that re-exports it; an alias names the module it aliases', () => {
    expect(at('shout', 'test_names', 0)).toMatchObject(one('python_module_attribute', 'src/app/util:shout@src/app/util.py'))
    expect(at('shout', 'test_names', 1)).toMatchObject(one('python_import', 'src/app/util:shout@src/app/util.py'))
    expect(at('shout', 'Engine.start')).toMatchObject(one('python_module_attribute', 'src/app/util:shout@src/app/util.py'))
    expect(at('quiet', 'Helper.run')).toMatchObject(one('python_module_attribute', 'src/app/util:quiet@src/app/util.py'))
  })

  it('FR6300 an instantiation binds the class, through the name an import gives it', () => {
    expect(calls.filter((c) => c.from.endsWith('test_names') && c.callee === 'Engine')).toMatchObject([one('python_import', 'src/app/core:Engine@src/app/core.py')])
    expect(calls.filter((c) => c.callee === 'Port' || c.callee === 'Pt').map((c) => c.candidates)).toEqual(expect.arrayContaining([['src/app/types:Port@src/app/types.py']]))
    expect(at('Helper', 'Engine.__init__')).toMatchObject(one('python_same_module', 'src/app/core:Helper@src/app/core.py'))
  })

  it('FR6300 a parameter that shadows an imported name, and a receiver nothing types, bind to nothing', () => {
    expect(at('shout', 'test_shadowed')).toMatchObject({ resolution: 'unresolved' })
    expect(at('start', 'test_shadowed')).toMatchObject({ resolution: 'unresolved' })
    expect(at('start', 'test_names', 0).resolution).toBe('candidate')
    expect(calls.filter((c) => c.from.endsWith('test_names') && c.callee === 'start').map((c) => c.resolution)).toEqual(['candidate', 'unresolved'])
  })
})

describe('FR6301 a method binds through the class the source gives its receiver', () => {
  it('FR6301 `self.x` takes the class of its annotation, its constructor call or the annotated parameter assigned to it; an attribute assigned anything else has none', () => {
    expect(at('open', 'Engine.start')).toMatchObject(one('python_declared_type', 'src/app/types:Port.open@src/app/types.py'))
    expect(at('run', 'Engine.start', 0)).toMatchObject(one('python_constructor_assignment', 'src/app/core:Helper.run@src/app/core.py'))
    expect(at('run', 'Engine.start', 1)).toMatchObject({ resolution: 'unresolved' })
    expect(at('label', 'Engine.start')).toMatchObject(one('python_declared_type', 'src/app/types:Kind.label@src/app/types.py'))
  })

  it('FR6301 `self.f()` is the enclosing class\'s, an inherited one the parent\'s, and `super().f()` the parent\'s', () => {
    expect(at('stop', 'Engine.start')).toMatchObject(one('python_self', 'src/app/core:Engine.stop@src/app/core.py'))
    expect(at('stop', 'Turbo.start')).toMatchObject(one('python_self', 'src/app/core:Engine.stop@src/app/core.py'))
    expect(at('start', 'Turbo.start')).toMatchObject(one('python_super', 'src/app/core:Engine.start@src/app/core.py'))
  })

  it('FR6301 a local assigned a constructor, an annotated parameter (a quoted one too) and a `T(...).f()` receiver bind to the class; a name assigned two things binds to none', () => {
    expect(at('start', 'test_names', 0)).toMatchObject(one('python_constructor_assignment', 'src/app/core:Engine.start@src/app/core.py'))
    expect(at('stop', 'test_names')).toMatchObject(one('python_import', 'src/app/core:Engine.stop@src/app/core.py'))
    expect(at('close', 'test_names')).toMatchObject(one('python_import', 'src/app/types:Port.close@src/app/types.py'))
    expect(at('stop', 'test_annotated')).toMatchObject(one('python_declared_type', 'src/app/core:Engine.stop@src/app/core.py'))
    expect(at('close', 'test_annotated')).toMatchObject(one('python_declared_type', 'src/app/types:Port.close@src/app/types.py'))
    // `None` is no other class, but a call whose result nothing types is: `other` is two things, so neither of its calls binds.
    expect(at('stop', 'test_reassigned').resolution).toBe('candidate')
    for (const callee of ['open', 'close']) expect(calls.filter((c) => c.from.endsWith('test_reassigned') && c.callee === callee).map((c) => c.resolution)).toEqual(['unresolved'])
  })

  it('FR6301 every bound row is the syntax tier\'s, a candidate and so inferred, and a call of an overloaded method reaches the one symbol of the set', () => {
    expect(calls.filter((c) => c.resolution === 'candidate').every((c) => c.origin === 'syntax')).toBe(true)
    expect(at('tune', 'Turbo.start')).toMatchObject(one('python_self', 'src/app/core:Engine.tune@src/app/core.py'))
  })
})

describe('FR6302 a base class and a use of a class bind the class, and the file that names it depends on it', () => {
  it('FR6302 `class Turbo(Engine)` inherits the Engine of the same module', () => {
    expect(heritage.filter((h) => h.from === 'src/app/core:Turbo')).toMatchObject([{ resolution: 'candidate', candidates: ['src/app/core:Engine@src/app/core.py'], origin: 'syntax' }])
  })

  it('FR6302 an annotation, a quoted annotation, a module attribute and a creation are references to the class, one per user and name', () => {
    const of = (from: string) => refs.filter((r) => r.from.endsWith(from)).map((r) => [r.candidates[0], r.detail?.use])
    expect(of('Engine.__init__')).toEqual(expect.arrayContaining([['src/app/types:Port@src/app/types.py', 'type'], ['src/app/types:Kind@src/app/types.py', 'create,type'], ['src/app/core:Helper@src/app/core.py', 'create']]))
    expect(of('test_annotated')).toEqual(expect.arrayContaining([['src/app/core:Engine@src/app/core.py', 'type'], ['src/app/types:Port@src/app/types.py', 'type']]))
    expect(refs.every((r) => r.resolution === 'candidate' && r.origin === 'syntax')).toBe(true)
    expect(refs.filter((r) => r.from.endsWith('Engine.__init__') && r.to === null && r.candidates.join() === 'src/app/types:Kind@src/app/types.py')).toHaveLength(1)
  })

  it('FR6302 a name from the standard library is not a reference the tier could bind, so no row is left for it', () => {
    expect(refs.filter((r) => r.resolution !== 'candidate')).toEqual([])
  })
})

describe('FR6303 the symbols of an overload set are one', () => {
  it('FR6303 the `@overload` stubs and the implementation after them are one method over the whole run, and a body inside it calls from it', () => {
    const tune = symbols.filter((s) => s.qualified_name.endsWith('Engine.tune'))
    expect(tune).toHaveLength(1)
    expect(tune[0]!.end_line - tune[0]!.start_line).toBeGreaterThanOrEqual(6)
    expect(calls.filter((c) => c.callee === 'stop' && c.from.endsWith('Engine.tune'))).toHaveLength(1)
  })
})

describe('FR6304 only the calls the adapter says it left unresolved for want of Pyright are bound', () => {
  const text = 'def f():\n    g()\n    g()\n\n\ndef g():\n    pass\n'
  const sym = (local_id: string, kind: string, name: string, start: number, end: number): Sym => ({ producer: 'python', local_id, path: 'a.py', kind, name, qualified_name: `a:${name}`, start, end })
  const symbols = [sym('a#module', 'module', 'a', 0, text.length), sym('a#f', 'function', 'f', 0, 28), sym('a#g', 'function', 'g', 30, text.length)]
  const call = (start: number, detail: Record<string, string>) => ({
    producer: { id: 'python' },
    rel: { type: 'calls', origin: 'syntax', source: { symbol: 'a#f' }, site: { path: 'a.py', range: { start_byte: start, end_byte: start + 3, start_line: 2, end_line: 2 } }, resolution: 'unresolved', reason: 'outside_capability', detail: { callee: 'g', ...detail } } as AnalyzeResponse['relationships'][number],
  })

  it('FR6304 a call that says pyright_off is a candidate, and the same call without it, as Pyright leaves one it cannot type, keeps the row the adapter wrote', () => {
    const [off, on] = constrain(symbols, [call(13, { why: 'pyright_off' }), call(20, { why: 'untyped_receiver' })], () => Buffer.from(text))
    expect(off!.rel).toMatchObject({ resolution: 'candidate', candidates: ['a#g'], detail: { rule: 'python_same_module' } })
    expect(on!.rel).toMatchObject({ resolution: 'unresolved', reason: 'outside_capability' })
  })

  it('FR6304 the version names the rules: a snapshot made under another is never reused', () => {
    expect(RESOLUTION_VERSION).toBeGreaterThanOrEqual(17)
  })
})
