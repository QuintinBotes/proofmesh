import fs from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool } from './helpers.js'

// #833 from the synthetic repro of the issue (C# adapter): framework rules that matched only `class` declarations read a record too. FR8970 to FR8975 are traced to this file (FR8975: the traceability entries and the CHANGELOG line).
const PROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n'
const FILES = {
  'App.csproj': PROJ,
  'EfCore.cs': fs.readFileSync(`${ROOT}/fixtures/cs-efcore-sites/repo/src/StandIns/EfCore.cs`, 'utf8'),
  'Mvc.cs': fs.readFileSync(`${ROOT}/fixtures/cs-efcore-sites/repo/src/StandIns/Mvc.cs`, 'utf8'),
  'Orders.cs': [
    'using System.ComponentModel.DataAnnotations.Schema;',
    'using Microsoft.EntityFrameworkCore;',
    'namespace System.ComponentModel.DataAnnotations.Schema { [AttributeUsage(AttributeTargets.Class)] public class TableAttribute(string name) : Attribute { } }',
    'namespace Syn;',
    '[Table("orders")]',
    'public record Order { public int Id { get; init; } }',
    'public class AppDb : DbContext { public DbSet<Order> Orders { get; set; } = null!; }',
    'public class OrderRepo(AppDb db) { public List<Order> All() => db.Orders.ToList(); }', '',
  ].join('\n'),
  'Handlers.cs': [
    'using MediatR;',
    'namespace MediatR',
    '{',
    '    public interface IRequest<out T> { }',
    '    public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { Task<TResponse> Handle(TRequest request, CancellationToken token); }',
    '}',
    'namespace Syn',
    '{',
    '    public record Ping(int Id) : IRequest<int>;',
    '    public record PingHandler(object dep) : IRequestHandler<Ping, int> { public Task<int> Handle(Ping request, CancellationToken token) => Task.FromResult(request.Id); }',
    '}', '',
  ].join('\n'),
  'Prewarm.cs': [
    'namespace Microsoft.Extensions.Hosting',
    '{',
    '    public interface IHostedService { Task StartAsync(CancellationToken c); Task StopAsync(CancellationToken c); }',
    '}',
    'namespace Syn',
    '{',
    '    public record Warmer(object dep) : Microsoft.Extensions.Hosting.IHostedService',
    '    {',
    '        public Task StartAsync(CancellationToken c) => Task.CompletedTask;',
    '        public Task StopAsync(CancellationToken c) => Task.CompletedTask;',
    '    }',
    '}', '',
  ].join('\n'),
  'Items.cs': [
    'using Microsoft.AspNetCore.Mvc;',
    'namespace Syn;',
    '[ApiController, Route("items")]',
    'public record ItemsController { [HttpGet("")] public int List() => 1; }', '',
  ].join('\n'),
}

type Rel = { type: string; other: { name: string } }
describe('#833', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)
  const rel = (name: string, path: string, types: string[], direction = 'out') => (tool(dataDir, 'get_relationships', { subject_id: { name, path }, direction, types }).data.relationships as Rel[]).map((r) => `${r.type} ${r.other.name}`)

  it('FR8970 [Table] on an Entity Framework Core record maps it like a class: the table, its entity, its DbSet accessor and one reader (OrderRepo.All)', () => {
    const t = (tool(dataDir, 'get_table_reach', { table: 'orders' }).data as unknown as { tables: Array<{ entities: Array<{ qualified_name: string; via: string }>; accessors: Array<{ qualified_name: string; readers: number }> }> }).tables[0]!
    expect(t.entities.map((e) => [e.qualified_name, e.via])).toEqual([['Syn.Order', 'maps_to']])
    expect(t.accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Syn.AppDb.Orders', 1]])
  })

  it('FR8971 a MediatR handler declared as a record handles its request', () => {
    expect(rel('PingHandler', 'Handlers.cs', ['handles'])).toEqual(['handles Ping'])
  })

  it('FR8972 a hosted service declared as a record runs as a job', () => {
    expect(rel('Warmer', 'Prewarm.cs', ['runs'], 'in').length).toBe(1)
  })

  it('FR8973 an MVC controller declared as a record exposes its actions', () => {
    expect(rel('List', 'Items.cs', ['exposes'], 'in').length).toBe(1)
  })
})

describe('FR8974 the C# adapter is version 0.1.11 or later, so C# snapshots built before records were read by these rules are analysed again', () => {
  it('FR8974 reports the version in its handshake', () => {
    const v = /const string AdapterVersion = "0\.1\.(\d+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))
    expect(Number(v?.[1])).toBeGreaterThanOrEqual(11)
  })
})
