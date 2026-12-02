import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool, withSnapshot } from './helpers.js'

// #804 for TypeScript's `super.x()`, from the synthetic repro of the issue. FR8676 is the trace of FR8675 below.
// Python, Java and Kotlin mark nothing, so a `super` call there keeps its dispatch (listed in the pull request).
describe('#804 TypeScript super.x()', () => {
  let dataDir: string
  const id = (name: string) => symbolId(dataDir, name)
  const dependents = (name: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [id(name)] }).data.dependents as Array<{ qualified_name: string }>).map((d) => d.qualified_name)
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'tsconfig.json': '{ "compilerOptions": { "strict": true, "target": "es2022", "module": "esnext", "moduleResolution": "bundler" }, "include": ["*.ts"] }\n',
      'repo.ts': [
        'export class Repo { select(): number { return 1 } }',
        'export class CityRepo extends Repo { select(): number { return super.select() + 1 } other(): number { return super.select() } }',
        'export class BillRepo extends Repo { select(): number { return 2 } }',
        'export function get(r: Repo): number { return r.select() }',
        '',
      ].join('\n'),
    }))
  }, 300000)

  it('FR8675 super.x() is marked not virtual, and a sibling override is not a dependent of the caller', () => {
    const nv = withSnapshot(dataDir, (db) => db.prepare(`select s.qualified_name as src, json_extract(a.detail, '$.non_virtual') as nv from assertion a join symbol s on s.id = a.source_id where a.type = 'calls' order by 1`).all()) as Array<{ src: string; nv: string | null }>
    expect(nv.filter((c) => c.nv).map((c) => c.src)).toEqual(['repo:CityRepo.other', 'repo:CityRepo.select'])
    expect(nv.find((c) => c.src === 'repo:get')?.nv).toBeNull()
    expect(dependents('repo:BillRepo.select')).toContain('repo:get')
    expect(dependents('repo:BillRepo.select')).not.toContain('repo:CityRepo.other')
    expect(dependents('repo:Repo.select')).toEqual(expect.arrayContaining(['repo:CityRepo.other', 'repo:CityRepo.select', 'repo:get', 'repo:BillRepo.select']))
  })
})
