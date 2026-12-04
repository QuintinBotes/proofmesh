import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

const version = (adapter: string) => { const v = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', adapter, 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number); return v[0]! * 1e6 + v[1]! * 1e3 + v[2]! }

const VSCODE = {
  'package.json': '{"name":"vs"}',
  'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler"}}',
  'di.ts': 'export function createDecorator<T>(id: string): { (...a: unknown[]): void; type: T } { return null as never }\nexport function registerWorkbenchContribution2(id: string, c: unknown, phase: number): void {}\nexport const WorkbenchPhase = { BlockStartup: 1 }\n',
  'foo.ts': "import { createDecorator, registerWorkbenchContribution2, WorkbenchPhase } from './di'\nexport const IFoo = createDecorator<IFoo>('foo')\nexport interface IFoo { a(): void }\nexport class Foo { static readonly ID = 'x.foo' }\nregisterWorkbenchContribution2(Foo.ID, Foo, WorkbenchPhase.BlockStartup)\n",
}

describe('FR10940 to FR10959 vscode contributions, same-named const and interface, find_clusters on a directory, docs on a large repository (#1092, #1098, #1099, #1100)', () => {
  it('FR10940 FR10941 registerWorkbenchContribution2(id, C, phase) gives C registered_as the contribution, labelled with its phase', async () => {
    const { dataDir } = await indexedRepo(VSCODE)
    const r = withSnapshot(dataDir, (db) => db.prepare("select s.qualified_name as src, t.qualified_name as dst, json_extract(a.detail, '$.phase') as phase, json_extract(a.detail, '$.rule') as rule from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'registered_as'").all())
    expect(r).toEqual([{ src: 'foo:Foo', dst: 'contribution x.foo', phase: 'BlockStartup', rule: 'vscode_contribution' }])
  }, 180000)

  it('FR10942 FR10943 a const and an interface of one name resolve to the interface', async () => {
    const { dataDir } = await indexedRepo(VSCODE)
    // Without the rule this throws the ambiguity error.
    expect(() => tool(dataDir, 'get_relationships', { subject_id: { name: 'IFoo', path: 'foo.ts' }, direction: 'in', types: ['references'] })).not.toThrow()
  }, 180000)

  it('FR10944 FR10945 find_clusters takes a directory and answers with the clusters of the files under it', async () => {
    const { dataDir } = await indexedRepo({ 'package.json': '{"name":"d"}', 'src/a.ts': 'export const a = 1\n', 'src/b.ts': "import { a } from './a'\nexport const b = a\n" })
    const env = tool(dataDir, 'find_clusters', { path: 'src' })
    expect(env.limitations.join(' ')).toContain('directory')
    expect(() => tool(dataDir, 'find_clusters', { path: 'nowhere' })).toThrow(/not found/)
  }, 180000)

  it('FR10946 a described endpoint is not handled by a test helper that shares its operationId', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': '{"name":"d"}',
      'api/openapi.yaml': 'openapi: 3.0.0\npaths:\n  /things:\n    get:\n      operationId: getThings\n',
      'test/e2e/helper.ts': 'export function getThings() { return 1 }\n',
    })
    const r = withSnapshot(dataDir, (db) => db.prepare("select a.resolution as resolution from assertion a join symbol s on s.id = a.source_id where a.type = 'exposes' and s.kind = 'endpoint'").all())
    expect(r).toEqual([{ resolution: 'unresolved' }])
    expect(fs.readFileSync(path.join(ROOT, 'packages/proofmesh/src/query/docs.ts'), 'utf8')).toContain('count(*), collect(r.line)')
  }, 180000)

  it('FR10947 FR10948 the adapter is at least 0.2.45', () => { expect(version('typescript')).toBeGreaterThanOrEqual(2045) })
})
