import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #718 again, from the synthetic repro of the new issue: a registered interface injected into a class lists the members that use it, not every member of the class. FR8074 is the trace of each behaviour below.
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const FILES = {
  'App.csproj': CSPROJ,
  'Di.cs': [
    'namespace Microsoft.Extensions.DependencyInjection;',
    'public interface IServiceCollection { }',
    'public static class Ext', '{', '    public static IServiceCollection AddScoped<TS, TI>(this IServiceCollection s) where TI : TS => s;', '    public static IServiceCollection AddScoped<TS>(this IServiceCollection s) where TS : class => s;', '}', '',
  ].join('\n'),
  'Store.cs': [
    'namespace Demo;', 'public interface IStore { int Load(); void Save(int v); }', 'public sealed class Store : IStore { public int Load() => 1; public void Save(int v) { } }',
    'public static class Setup { public static void Run(Microsoft.Extensions.DependencyInjection.IServiceCollection s) { Microsoft.Extensions.DependencyInjection.Ext.AddScoped<IStore, Store>(s); Microsoft.Extensions.DependencyInjection.Ext.AddScoped<Primary>(s); Microsoft.Extensions.DependencyInjection.Ext.AddScoped<Classic>(s); } }', '',
  ].join('\n'),
  'Primary.cs': [
    'namespace Demo;', 'public interface IPrimary { int Run(); }',
    'public sealed partial class Primary(IStore store) : IPrimary', '{',
    '    public const int Limit = 5;', '    private static string Label() => "x";',
    '    public int Run() { return Read() + Limit; }', '    private int Read() { return store.Load(); }', '    public int Unrelated() { return Limit + Label().Length; }', '}', '',
  ].join('\n'),
  'Primary.More.cs': 'namespace Demo;\npublic sealed partial class Primary { public void Write() { store.Save(1); }  public int Other() => 2; }\n',
  'Classic.cs': [
    'namespace Demo;', 'public sealed class Classic', '{',
    '    private readonly IStore _store;', '    public Classic(IStore store) { _store = store; }',
    '    public int Use() { return _store.Load(); }', '    public int Unrelated() { return 3; }', '}', '',
  ].join('\n'),
  'Caller.cs': 'namespace Demo;\npublic sealed class Caller { public int Go(Primary p) { return p.Run(); } public int Skip(Primary p) { return p.Other(); } }\n',
}

describe('C# injected registered interface (#718)', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR8070 a registered interface a class takes by constructor lists the class and the members that use it, whatever the constructor form', () => {
    const impact = tool(dataDir, 'analyze_impact', { subject_ids: [{ name: 'Demo.IStore', path: 'Store.cs' }], limits: { max_depth: 1 } }).data as { dependents: Array<{ qualified_name: string }> }
    const names = impact.dependents.map((d) => d.qualified_name).sort()
    expect(names).toEqual(expect.arrayContaining(['Demo.Classic', 'Demo.Classic.Use', 'Demo.Primary', 'Demo.Primary.Read', 'Demo.Primary.Write']))
    for (const unrelated of ['Demo.Primary.Limit', 'Demo.Primary.Label', 'Demo.Primary.Unrelated', 'Demo.Primary.Other', 'Demo.Primary.Run', 'Demo.Classic.Unrelated']) expect(names).not.toContain(unrelated)
  })

  it('FR8071 the callers of a member that uses it are reached through that member, one level further each', () => {
    const impact = tool(dataDir, 'analyze_impact', { subject_ids: [{ name: 'Demo.IStore', path: 'Store.cs' }], limits: { max_depth: 3 } }).data as { dependents: Array<{ qualified_name: string; depth: number }> }
    const depth = (n: string) => impact.dependents.find((d) => d.qualified_name === n)?.depth
    expect([depth('Demo.Primary.Read'), depth('Demo.Primary.Run')]).toEqual([1, 2])
  })
})
