import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool, withSnapshot } from './helpers.js'

// #804 from the synthetic repro of the issue (C# adapter, no build evaluation). FR8676 is the trace of each behaviour below.
const FILES = {
  'App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n',
  'Repos.cs': [
    'namespace Syn;',
    'public class Repo { public virtual int Select() => 1; public virtual int Count() => 0; }',
    'public class CityRepo : Repo { public override int Select() => base.Select() + 1; public override int Count() => this.Select() + base.Count(); public int Other() => base.Select(); }',
    'public class BillRepo : Repo { public override int Select() => 2; public override int Count() => 3; }',
    'public sealed class Shop { private readonly Repo _repo; public Shop(Repo repo) { _repo = repo; } public int Get() => _repo.Select(); }',
    '',
  ].join('\n'),
  'tests/RepoTests.cs': [
    'namespace Syn.Tests;',
    'public class RepoTests',
    '{',
    '    [Xunit.Fact] public void ThroughBase() { new CityRepo().Select(); }',
    '    [Xunit.Fact] public void Virtually() { new Shop(null!).Get(); }',
    '}',
    '',
  ].join('\n'),
}

describe('#804', () => {
  let dataDir: string
  const id = (name: string) => symbolId(dataDir, name)
  const dependents = (name: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [id(name)] }).data.dependents as Array<{ qualified_name: string }>).map((d) => d.qualified_name)
  const reaches = (from: string, to: string) => (tool(dataDir, 'trace_paths', { source_id: id(from), target_id: id(to) }).data.paths as unknown[]).length > 0
  const tests = (name: string) => (tool(dataDir, 'find_tests', { subject_ids: [id(name)] }).data.tests as Array<{ name: string }>).map((t) => t.name).sort()
  const rel = (name: string, direction: 'in' | 'out') => (tool(dataDir, 'get_relationships', { subject_id: { name, path: 'Repos.cs' }, direction, types: ['calls'] }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name).sort()
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR8670 a call through base. of a virtual member says it is not virtual, and an ordinary call does not', () => {
    const calls = withSnapshot(dataDir, (db) => db.prepare(`select s.qualified_name as src, t.qualified_name as dst, json_extract(a.detail, '$.non_virtual') as nv from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'calls' order by 1, 2`).all()) as Array<{ src: string; dst: string; nv: string | null }>
    expect(calls.filter((c) => c.nv).map((c) => `${c.src} > ${c.dst}`)).toEqual(['Syn.CityRepo.Count > Syn.Repo.Count', 'Syn.CityRepo.Other > Syn.Repo.Select', 'Syn.CityRepo.Select > Syn.Repo.Select'])
    expect(calls.find((c) => c.src === 'Syn.Shop.Get')?.nv).toBeNull()
    expect(calls.find((c) => c.src === 'Syn.CityRepo.Count' && c.dst === 'Syn.CityRepo.Select')?.nv).toBeNull()
  })

  it('FR8671 get_relationships: the override that calls base. calls the base member only, and the other override has no such caller', () => {
    expect(rel('CityRepo.Select', 'out')).toEqual(['Syn.Repo.Select'])
    expect(rel('BillRepo.Select', 'in')).toEqual(['Syn.Shop.Get'])
    expect(rel('Repo.Select', 'in')).toEqual(['Syn.CityRepo.Other', 'Syn.CityRepo.Select', 'Syn.Shop.Get'])
  })

  it('FR8672 analyze_impact: a sibling override is not a dependent of the one that calls base., the base member and its callers still are', () => {
    expect(dependents('Syn.BillRepo.Select')).toContain('Syn.Shop.Get')
    expect(dependents('Syn.BillRepo.Select')).not.toContain('Syn.CityRepo.Select')
    expect(dependents('Syn.BillRepo.Select')).not.toContain('Syn.CityRepo.Other')
    expect(dependents('Syn.BillRepo.Count')).not.toContain('Syn.CityRepo.Count')
    expect(dependents('Syn.Repo.Select')).toEqual(expect.arrayContaining(['Syn.CityRepo.Select', 'Syn.CityRepo.Other', 'Syn.Shop.Get', 'Syn.BillRepo.Select']))
  })

  it('FR8673 trace_paths: a path does not go from the base. call down to another override, and still reaches the base member', () => {
    // Other is no override, so the walk does not climb from it by dispatch: base.Select() is the only way to Repo.Select.
    expect(reaches('Syn.CityRepo.Other', 'Syn.Repo.Select')).toBe(true)
    expect(reaches('Syn.CityRepo.Other', 'Syn.BillRepo.Select')).toBe(false)
    expect(reaches('Syn.Shop.Get', 'Syn.BillRepo.Select')).toBe(true)
    expect(reaches('Syn.Shop.Get', 'Syn.CityRepo.Select')).toBe(true)
  })

  it('FR8674 find_tests: a test that reaches an override only through another override\'s base. call is not a test of it', () => {
    expect(tests('Syn.BillRepo.Select')).toEqual(['Virtually'])
    expect(tests('Syn.Repo.Select')).toEqual(['ThroughBase', 'Virtually'])
    expect(tests('Syn.CityRepo.Select')).toEqual(['ThroughBase', 'Virtually'])
  })
})
