import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool } from './helpers.js'

// #826 from the synthetic repro of the issue (C# adapter, no build evaluation). FR9000 is the trace of the behaviour below; FR9001 is the traceability entry and changelog line.
// The registration sits in `A/Wire.cs`, which sorts before `Store.cs`: the walk meets the registered_as edge first.
const PROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n'
const STORE = [
  'namespace Syn;',
  'public interface IStore { string? FindRecent(string key); }',
  'public sealed class Store : IStore',
  '{',
  '    private const string Unknown = "Unknown";',
  '    public string? FindRecent(string key) => key == Unknown ? null : key;',
  '}', '',
].join('\n')
const WIRE = [
  'using Microsoft.Extensions.DependencyInjection;',
  'namespace Microsoft.Extensions.DependencyInjection',
  '{',
  '    public interface IServiceCollection { }',
  '    public static class Ext { public static IServiceCollection AddScoped<TService, TImpl>(this IServiceCollection s) where TService : class where TImpl : class, TService => s; }',
  '}',
  'namespace Syn',
  '{',
  '    public static class Wire { public static IServiceCollection AddAll(this IServiceCollection s) { s.AddScoped<IStore, Store>(); return s; } }',
  '}', '',
].join('\n')

describe('#826', () => {
  const dependents = (dataDir: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [symbolId(dataDir, 'Syn.IStore')] }).data.dependents as Array<{ qualified_name: string; relationship?: string }>)
  let registered: Array<{ qualified_name: string; relationship?: string }>, plain: Array<{ qualified_name: string }>
  beforeAll(async () => {
    registered = dependents((await indexedRepo({ 'App.csproj': PROJ, 'Store.cs': STORE, 'A/Wire.cs': WIRE })).dataDir)
    plain = dependents((await indexedRepo({ 'App.csproj': PROJ, 'Store.cs': STORE })).dataDir)
  }, 300000)

  it('FR9000 an interface\'s dependents never include its implementer\'s private constant, registered in the container or not', () => {
    expect(registered.find((d) => d.qualified_name === 'Syn.Store')?.relationship).toBe('registered_as')
    for (const names of [registered, plain].map((r) => r.map((d) => d.qualified_name))) {
      expect(names).toEqual(expect.arrayContaining(['Syn.Store', 'Syn.Store.FindRecent']))
      expect(names).not.toContain('Syn.Store.Unknown')
    }
  })
})
