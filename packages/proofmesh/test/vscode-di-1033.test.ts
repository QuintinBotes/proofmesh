import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, symbolId, tool, withSnapshot } from './helpers.js'

const rows = (dataDir: string, type: string) => withSnapshot(dataDir, (db) => db.prepare("select s.qualified_name as src, t.qualified_name as dst, a.resolution as resolution, json_extract(a.detail, '$.rule') as rule from assertion a join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id where a.type = ? order by a.id").all(type) as Array<{ src: string; dst: string | null; resolution: string; rule: string }>)

const FILES = {
  'package.json': '{"name":"vs"}',
  'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler"}}',
  'di.ts': "export function createDecorator<T>(id: string): { (...a: unknown[]): void; type: T } { return null as never }\nexport function registerSingleton(id: unknown, ctor: unknown, t?: number): void {}\nexport function registerAction2(a: unknown): void {}\nexport class Action2 { constructor(public d: { id: string }) {} }\n",
  'foo.ts': "import { createDecorator, registerSingleton, registerAction2, Action2 } from './di'\nexport const IFoo = createDecorator<IFoo>('foo')\nexport interface IFoo { a(): void }\nclass Foo implements IFoo { a() {} }\nregisterSingleton(IFoo, Foo, 1)\nexport class Toggle extends Action2 { static readonly ID = 'x.toggle'; constructor() { super({ id: Toggle.ID }) } run() {} }\nregisterAction2(Toggle)\nregisterAction2(class Bar extends Action2 { constructor() { super({ id: 'x.bar' }) } run() {} })\nregisterAction2(class extends Action2 { constructor() { super({ id: dyn() }) } run() {} })\ndeclare function dyn(): string\n",
}

describe('FR10620 to FR10626 VS Code registerSingleton and registerAction2 are framework wiring (#1033)', () => {
  it('FR10620 FR10621 registerSingleton(IFoo, Foo) gives Foo registered_as the IFoo interface', async () => {
    const { dataDir } = await indexedRepo(FILES)
    expect(rows(dataDir, 'registered_as')).toEqual([{ src: 'foo:Foo', dst: 'foo:IFoo', resolution: 'resolved', rule: 'vscode_singleton' }])
  }, 180000)

  it('FR10622 FR10623 FR10624 registerAction2 gives a command endpoint that exposes run; an unreadable id is unresolved', async () => {
    const { dataDir } = await indexedRepo(FILES)
    const r = rows(dataDir, 'exposes').filter((x) => x.rule === 'vscode_action2')
    expect(r.map((x) => `${x.src} -> ${x.dst} ${x.resolution}`)).toEqual(expect.arrayContaining(['command x.toggle -> foo:Toggle.run resolved', 'command x.bar -> foo:Bar.run resolved']))
    expect(r.filter((x) => x.resolution === 'unresolved')).toHaveLength(1)
  }, 180000)

  it('FR10625 FR10626 the TypeScript adapter is at least 0.2.39', () => {
    const version = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'typescript', 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(version[0]! * 1e6 + version[1]! * 1e3 + version[2]!).toBeGreaterThanOrEqual(2039)
  })
})

const REST = {
  ...FILES,
  'rest.ts': [
    "import { createDecorator, registerSingleton, registerAction2, Action2 } from './di'",
    "export const IBar = createDecorator<IBar>('bar')",
    "export interface IBar { b(): void }",
    "declare class SyncDescriptor { constructor(c: unknown, ...a: unknown[]) }",
    "class Sync2 implements IBar { b() {} }",
    "class Hidden implements IBar { b() {} }",
    "registerSingleton(IBar, new SyncDescriptor(Sync2, [], true))",
    "abstract class Base extends Action2 { constructor() { const id = 'x.mid' as const; super({ id }) } run() {} }",
    "class Mid extends Base {}",
    "registerAction2(class MidReg extends Mid {})",
    "class Own extends Mid { run() {} }",
    "registerAction2(class OwnReg extends Own {})",
  ].join('\n') + '\n',
}

describe('FR10660 to FR10666 the rest of VS Code wiring (#1033)', () => {
  it('FR10660 FR10661 FR10662 FR10663 SyncDescriptor, a base-class id and an inherited run are read', async () => {
    const { dataDir } = await indexedRepo(REST)
    expect(rows(dataDir, 'registered_as').map((x) => `${x.src} -> ${x.dst}`)).toContain('rest:Sync2 -> rest:IBar')
    const r = rows(dataDir, 'exposes').filter((x) => x.rule === 'vscode_action2' && x.resolution === 'resolved').map((x) => `${x.src} -> ${x.dst}`)
    expect(r).toContain('command x.mid -> rest:Base.run')
    expect(r).toContain('command x.mid -> rest:Own.run')
  }, 180000)

  it('FR10664 FR10665 a class with no registered_as row gets a limitation, a registered one does not', async () => {
    const { dataDir } = await indexedRepo(REST)
    const ask = (name: string) => tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, name), direction: 'out', types: ['registered_as'] }).limitations as string[]
    expect(ask('rest:Hidden').some((l) => l.includes('registerSingleton'))).toBe(true)
    expect(ask('rest:Sync2').some((l) => l.includes('registerSingleton'))).toBe(false)
  }, 180000)

  it('FR10666 the TypeScript adapter is at least 0.2.42', () => {
    const version = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'typescript', 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(version[0]! * 1e6 + version[1]! * 1e3 + version[2]!).toBeGreaterThanOrEqual(2042)
  })
})
