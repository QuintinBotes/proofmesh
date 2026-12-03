import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

// #869 from the synthetic repro of the issue (C# adapter, no build evaluation), FR9250 to FR9253 (FR9254: the entries and the changelog line).
// Town and Room both derive from Localized; Localized.GetName calls the virtual GetDefaultTongue() on this. The endpoint reaches GetName only
// through a Town (directly, and through Town.ToString's base call), so Room's override, and the Owner it reads, are not what it runs.
const FILES = {
  'App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n',
  'StandIns.cs': fs.readFileSync(path.join(ROOT, 'fixtures', 'cs-reads', 'repo', 'src', 'Shop', 'StandIns.cs'), 'utf8'),
  'Model.cs': [
    'using Microsoft.EntityFrameworkCore;',
    'using Microsoft.AspNetCore.Mvc;',
    'namespace Atlas;',
    'public sealed class Tongue { public string Code { get; set; } = ""; }',
    'public abstract class Entity { public int Id { get; set; } }',
    'public abstract class Localized : Entity',
    '{',
    '    public string Name { get; set; } = "";',
    '    public virtual Tongue GetDefaultTongue() => new Tongue();',
    '    public string GetName() => GetDefaultTongue().Code + Name;',
    '    public virtual string Describe() => this.GetName();',
    '}',
    'public class Owner : Entity { public Tongue Tongue { get; set; } = null!; }',
    'public sealed class Town : Localized { public string LocalName { get; set; } = ""; public string GetTitle() => GetName() + LocalName; public override string Describe() => base.Describe() + LocalName; }',
    'public sealed class Room : Localized { public Owner Owner { get; set; } = null!; public override Tongue GetDefaultTongue() => Owner.Tongue; }',
    'public sealed class Village : Localized { public Tongue Spoken { get; set; } = null!; public override Tongue GetDefaultTongue() => Spoken; }',
    'public class AtlasContext : DbContext',
    '{',
    '    public DbSet<Town> Towns { get; set; } = null!;',
    '    public DbSet<Room> Rooms { get; set; } = null!;',
    '    public DbSet<Village> Villages { get; set; } = null!;',
    '    public DbSet<Owner> Owners { get; set; } = null!;',
    '}',
    '[Route("api/places")]',
    'public class PlacesController : ControllerBase',
    '{',
    '    [HttpGet("town")] public string ForTown(Town town) => town.GetTitle() + town.Describe();',
    '    [HttpGet("any")] public string ForAny(Localized place) => place.GetName();',
    '}',
    '',
  ].join('\n'),
}

describe('#869', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)
  const reads = (endpoint: string) => ((tool(dataDir, 'get_property_reads', { endpoint }).data as { static_reads: Array<{ entity: string; property: string }> }).static_reads).map((r) => `${r.entity}.${r.property}`).sort()

  it('FR9250 a call of an instance method on this, written X(), this.X() or base.X(), says its receiver is this, and a call on another object does not', () => {
    const calls = withSnapshot(dataDir, (db) => db.prepare(`select s.qualified_name as src, t.qualified_name as dst, json_extract(a.detail, '$.receiver') as receiver from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'calls' and t.qualified_name like 'Atlas.%' order by 1, 2`).all()) as Array<{ src: string; dst: string; receiver: string | null }>
    expect(calls.filter((c) => c.receiver === 'this').map((c) => `${c.src} > ${c.dst}`)).toEqual([
      'Atlas.Localized.Describe > Atlas.Localized.GetName',
      'Atlas.Localized.GetName > Atlas.Localized.GetDefaultTongue',
      'Atlas.Town.Describe > Atlas.Localized.Describe',
      'Atlas.Town.GetTitle > Atlas.Localized.GetName',
    ])
    expect(calls.filter((c) => c.src.startsWith('Atlas.PlacesController')).every((c) => c.receiver === null)).toBe(true)
  })

  it('FR9251 get_property_reads: an endpoint that reaches a base method through a Town does not read what sibling overrides read', () => {
    expect(reads('GET api/places/town')).toEqual(['Atlas.Localized.Name', 'Atlas.Town.LocalName'])
  })

  it('FR9252 get_property_reads: a call through the base type still reaches every override', () => {
    expect(reads('GET api/places/any')).toEqual(['Atlas.Localized.Name', 'Atlas.Owner.Tongue', 'Atlas.Room.Owner', 'Atlas.Village.Spoken'])
  })

  it('FR9253 the C# adapter is version 0.1.14 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1014)
  })
})
