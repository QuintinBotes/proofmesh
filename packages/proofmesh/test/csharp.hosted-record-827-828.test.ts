import fs from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool } from './helpers.js'

// #827 and #828 from the synthetic repros of the issues (C# adapter). FR8910 to FR8913 are traced to this file.
const PROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n'
const FILES = {
  'App.csproj': PROJ,
  'LinqToDB.cs': fs.readFileSync(`${ROOT}/fixtures/cs-linq2db/repo/src/StandIns/LinqToDB.cs`, 'utf8'),
  'Prewarm.cs': [
    'using Microsoft.Extensions.Hosting;',
    'namespace Microsoft.Extensions.Hosting',
    '{',
    '    public interface IHostedService { Task StartAsync(CancellationToken c); Task StopAsync(CancellationToken c); }',
    '}',
    'namespace Syn',
    '{',
    '    internal sealed class Prewarm(object dep) : IHostedService',
    '    {',
    '        public Task StartAsync(CancellationToken c) => Task.CompletedTask;',
    '        public Task StopAsync(CancellationToken c) => Task.CompletedTask;',
    '    }',
    '}', '',
  ].join('\n'),
  'Gadgets.cs': [
    'using LinqToDB;',
    'using LinqToDB.Mapping;',
    'namespace Syn;',
    '[Table("gadgets")]',
    'public record Gadget { [PrimaryKey, Column] public int Id { get; set; } [Column] public string Name { get; set; } = ""; }',
    'public class GadgetDb : LinqToDB.DataConnection { public ITable<Gadget> Gadgets => this.GetTable<Gadget>(); }',
    'public class GadgetRepo(GadgetDb db) { public List<Gadget> Named(string n) => db.Gadgets.Where(g => g.Name == n).ToList(); }', '',
  ].join('\n'),
}

describe('#827 #828', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR8910 a type-level question with the plain name of a hosted-service class takes the class, not the job it declares', () => {
    const env = tool(dataDir, 'get_relationships', { subject_id: { name: 'Prewarm', path: 'Prewarm.cs' }, direction: 'out', types: ['implements'] })
    expect((env.data.relationships as Array<{ type: string; other: { name: string } }>).map((r) => `${r.type} ${r.other.name}`)).toEqual(['implements IHostedService'])
  })

  it('FR8911 [Table] on a linq2db record maps it like a class: the table, its entity, its accessor and one reader (GadgetRepo.Named)', () => {
    const t = (tool(dataDir, 'get_table_reach', { table: 'gadgets' }).data as unknown as { tables: Array<{ entities: Array<{ qualified_name: string; via: string }>; accessors: Array<{ qualified_name: string; readers: number }>}> }).tables[0]!
    expect(t.entities.map((e) => [e.qualified_name, e.via])).toEqual([['Syn.Gadget', 'maps_to']])
    expect(t.accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Syn.GadgetDb.Gadgets', 1]])
  })
})

describe('FR8912 the C# adapter is version 0.1.10 or later, so C# snapshots built before records were mapped are analysed again', () => {
  it('FR8912 reports the version in its handshake', () => {
    const v = /const string AdapterVersion = "0\.1\.(\d+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))
    expect(Number(v?.[1])).toBeGreaterThanOrEqual(10)
  })
})
