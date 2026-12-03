import fs from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import path from 'node:path'
import { indexedRepo, ROOT, symbolId, tool, withSnapshot } from './helpers.js'

// FR9577: the entries and the changelog line. #875 from the synthetic repro of the issue (C# adapter, no build evaluation): trace_paths, analyze_impact and find_tests take the type an object
// is known to be, as get_property_reads does (#869). Run is a base method that calls the abstract Load on this.
const FILES = {
  'App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n',
  'Repos.cs': [
    'namespace Syn;',
    'public abstract class Repo { public int Run() => Load(); public int Twice() => this.Run(); protected abstract int Load(); public virtual int Check() => Load(); }',
    'public class CityRepo : Repo { protected override int Load() => 1; public int Own() => Run(); public override int Check() => base.Check(); }',
    'public class BillRepo : Repo { protected override int Load() => 2; public int Own() => Run(); }',
    'public sealed class CityService { public int F(CityRepo r) => r.Run(); public int T(CityRepo r) => r.Twice(); public int C(CityRepo r) => r.Check(); }',
    'public sealed class AnyService { public int G(Repo r) => r.Run(); }',
    'public sealed class HeldService { private readonly CityRepo _repo = new(); public int H() => _repo.Run(); }',
    '',
  ].join('\n'),
  'tests/RepoTests.cs': [
    'namespace Syn.Tests;',
    'public class RepoTests',
    '{',
    '    [Xunit.Fact] public void ThroughCity() { new CityService().F(null!); }',
    '    [Xunit.Fact] public void ThroughAny() { new AnyService().G(null!); }',
    '}',
    '',
  ].join('\n'),
}

describe('#875', () => {
  let dataDir: string
  const id = (name: string) => symbolId(dataDir, `Syn.${name}`)
  const dependents = (name: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [id(name)] }).data.dependents as Array<{ qualified_name: string }>).map((d) => d.qualified_name).sort()
  const reaches = (from: string, to: string) => (tool(dataDir, 'trace_paths', { source_id: id(from), target_id: id(to) }).data.paths as unknown[]).length > 0
  const tests = (name: string) => (tool(dataDir, 'find_tests', { subject_ids: [id(name)] }).data.tests as Array<{ name: string }>).map((t) => t.name).sort()
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR9570 a call on an object whose type is a class derived from the type that declares the member says that type, and a call on the declaring type does not', () => {
    const calls = withSnapshot(dataDir, (db) => db.prepare(`select s.qualified_name as src, t.qualified_name as dst, json_extract(a.detail, '$.receiver_type') as type from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'calls' and s.qualified_name like 'Syn.%' order by 1, 2`).all()) as Array<{ src: string; dst: string; type: string | null }>
    expect(calls.filter((c) => c.type).map((c) => `${c.src} > ${c.dst} on ${c.type}`)).toEqual([
      'Syn.CityService.F > Syn.Repo.Run on Syn.CityRepo',
      'Syn.CityService.T > Syn.Repo.Twice on Syn.CityRepo',
      'Syn.HeldService.H > Syn.Repo.Run on Syn.CityRepo',
    ])
    expect(calls.find((c) => c.src === 'Syn.AnyService.G')?.type).toBeNull()
  })

  it('FR9571 trace_paths: a call on a CityRepo, or on this in a method that CityRepo inherits, reaches CityRepo.Load only', () => {
    expect(reaches('CityService.F', 'CityRepo.Load')).toBe(true)
    expect(reaches('CityService.F', 'BillRepo.Load')).toBe(false)
    expect(reaches('HeldService.H', 'BillRepo.Load')).toBe(false)
    expect(reaches('CityService.T', 'CityRepo.Load')).toBe(true)
    expect(reaches('CityService.T', 'BillRepo.Load')).toBe(false)
    expect(reaches('CityRepo.Own', 'CityRepo.Load')).toBe(true)
    expect(reaches('CityRepo.Own', 'BillRepo.Load')).toBe(false)
    expect(reaches('CityService.C', 'BillRepo.Load')).toBe(false)
  })

  it('FR9572 trace_paths: a call through the base type, or a walk from the base method, still reaches every override', () => {
    expect(reaches('AnyService.G', 'CityRepo.Load')).toBe(true)
    expect(reaches('AnyService.G', 'BillRepo.Load')).toBe(true)
    expect(reaches('Repo.Run', 'CityRepo.Load')).toBe(true)
    expect(reaches('Repo.Run', 'BillRepo.Load')).toBe(true)
  })

  it('FR9573 analyze_impact: an override is not changed for a caller that holds a sibling type, and every caller through the base type is', () => {
    expect(dependents('BillRepo.Load')).toEqual(['Syn.AnyService.G', 'Syn.BillRepo.Own', 'Syn.Repo.Check', 'Syn.Repo.Run', 'Syn.Repo.Twice', 'Syn.Tests.RepoTests.ThroughAny'])
    expect(dependents('CityRepo.Load')).toEqual(['Syn.AnyService.G', 'Syn.CityRepo.Check', 'Syn.CityRepo.Own', 'Syn.CityService.C', 'Syn.CityService.F', 'Syn.CityService.T', 'Syn.HeldService.H', 'Syn.Repo.Check', 'Syn.Repo.Run', 'Syn.Repo.Twice', 'Syn.Tests.RepoTests.ThroughAny', 'Syn.Tests.RepoTests.ThroughCity'])
  })

  it('FR9574 find_tests: a test that runs a CityRepo does not cover BillRepo.Load, and a test through the base type covers both', () => {
    expect(tests('BillRepo.Load')).toEqual(['ThroughAny'])
    expect(tests('CityRepo.Load')).toEqual(['ThroughAny', 'ThroughCity'])
  })

  it('FR9575 the C# adapter is version 0.1.15 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1015)
  })
})

// get_property_reads shares the walk: GetName is declared in Localized and called on a Town, whose class does not override GetDefaultTongue, so only Localized's own runs.
describe('#875 property reads', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n',
      'StandIns.cs': fs.readFileSync(path.join(ROOT, 'fixtures', 'cs-reads', 'repo', 'src', 'Shop', 'StandIns.cs'), 'utf8'),
      'Model.cs': [
        'using Microsoft.EntityFrameworkCore;',
        'using Microsoft.AspNetCore.Mvc;',
        'namespace Atlas;',
        'public sealed class Tongue { public string Code { get; set; } = ""; }',
        'public abstract class Localized { public int Id { get; set; } public string Name { get; set; } = ""; public virtual Tongue GetDefaultTongue() => new Tongue(); public string GetName() => GetDefaultTongue().Code + Name; }',
        'public sealed class Town : Localized { }',
        'public sealed class Room : Localized { public string Owner { get; set; } = ""; public override Tongue GetDefaultTongue() { var o = Owner; return new Tongue(); } }',
        'public class AtlasContext : DbContext { public DbSet<Town> Towns { get; set; } = null!; public DbSet<Room> Rooms { get; set; } = null!; }',
        '[Route("api/places")]',
        'public class PlacesController : ControllerBase',
        '{',
        '    [HttpGet("town")] public string ForTown(Town town) => town.GetName();',
        '    [HttpGet("any")] public string ForAny(Localized place) => place.GetName();',
        '}',
        '',
      ].join('\n'),
    }))
  }, 300000)
  const reads = (endpoint: string) => ((tool(dataDir, 'get_property_reads', { endpoint }).data as { static_reads: Array<{ entity: string; property: string }> }).static_reads).map((r) => `${r.entity}.${r.property}`).sort()

  it('FR9576 get_property_reads: a call on a Town of a method Localized declares does not read what a sibling override reads, and a call through Localized does', () => {
    expect(reads('GET api/places/town')).toEqual(['Atlas.Localized.Name'])
    expect(reads('GET api/places/any')).toEqual(['Atlas.Localized.Name', 'Atlas.Room.Owner'])
  })
})
