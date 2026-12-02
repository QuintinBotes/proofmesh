import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, symbolId, tool, withSnapshot } from './helpers.js'

// #810, from the synthetic repro of the issue: `super` calls in Python, Java and Kotlin are marked like C#'s `base.` (#804), and trace_paths
// does not go up from an override to its base and down to a sibling override unless a call dispatches there. FR8704 is the trace of FR8700 to FR8703.
const KT = 'package p\n\nopen class Repo {\n    open fun select(): Int {\n        return 1\n    }\n}\n\nclass CityRepo : Repo() {\n    override fun select(): Int {\n        return super.select() + 1\n    }\n\n    fun plain(): Int {\n        return select()\n    }\n}\n\nclass BillRepo : Repo() {\n    override fun select(): Int {\n        return 2\n    }\n}\n'

describe('#810 super calls and trace_paths over siblings', () => {
  let dataDir: string
  const id = (name: string) => symbolId(dataDir, name)
  const reaches = (from: string, to: string) => (tool(dataDir, 'trace_paths', { source_id: id(from), target_id: id(to) }).data.paths as unknown[]).length > 0
  const dependents = (name: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [id(name)] }).data.dependents as Array<{ qualified_name: string }>).map((d) => d.qualified_name)
  const nonVirtual = () => withSnapshot(dataDir, (db) => rows(db, 'calls').filter((c) => c.detail?.non_virtual).map((c) => `${c.from} ${c.resolution}`).sort())
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'repo.py': [
        'class Repo:', '  def select(self): return 1', 'class CityRepo(Repo):', '  def select(self): return super().select() + 1', '  def plain(self): return self.select()',
        '  def through(self, r: Repo): return r.select()', 'class BillRepo(Repo):', '  def select(self): return 2', 'def get(r: Repo): return r.select()', '',
      ].join('\n'),
      'j/pom.xml': '<project/>',
      'j/src/main/java/Repo.java': 'class Repo { int select() { return 1; } }\nclass CityRepo extends Repo { int select() { return super.select() + 1; } int plain() { return select(); } }\nclass BillRepo extends Repo { int select() { return 2; } }\n',
      'settings.gradle.kts': 'include("app")\n',
      'app/build.gradle.kts': '',
      'app/src/main/kotlin/p/repo.kt': KT,
    }))
  }, 300000)

  it('FR8700 a Python super().x() call is marked not virtual, and a sibling override is not a dependent of its caller', () => {
    expect(nonVirtual().filter((c) => c.startsWith('repo:'))).toEqual(['repo:CityRepo.select resolved'])
    expect(dependents('repo:BillRepo.select')).toContain('repo:get')
    expect(dependents('repo:BillRepo.select')).not.toContain('repo:CityRepo.select')
    expect(dependents('repo:Repo.select')).toEqual(expect.arrayContaining(['repo:CityRepo.select', 'repo:get', 'repo:BillRepo.select']))
  })

  it('FR8701 a Java super.x() call and a Kotlin super.x() call are marked not virtual; a call on this or by a bare name is not', () => {
    expect(nonVirtual().filter((c) => !c.startsWith('repo:'))).toEqual(['CityRepo.select candidate', 'p.CityRepo.select candidate'])
  })

  it('FR8702 trace_paths does not go from an override up to its base and down to a sibling override', () => {
    expect(reaches('repo:CityRepo.select', 'repo:Repo.select')).toBe(true)
    expect(reaches('repo:CityRepo.select', 'repo:BillRepo.select')).toBe(false)
    expect(reaches('repo:BillRepo.select', 'repo:CityRepo.select')).toBe(false)
  })

  it('FR8703 trace_paths still goes down to every override from a virtual call, and from the base member itself', () => {
    expect(reaches('repo:CityRepo.through', 'repo:BillRepo.select')).toBe(true)
    expect(reaches('repo:CityRepo.through', 'repo:CityRepo.select')).toBe(true)
    expect(reaches('repo:get', 'repo:BillRepo.select')).toBe(true)
    expect(reaches('repo:Repo.select', 'repo:BillRepo.select')).toBe(true)
  })
})
