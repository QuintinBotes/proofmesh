import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, withSnapshot } from './helpers.js'

// #708, #710, #718, from the synthetic repros of the issues (C# adapter, no build evaluation). FR7604 is the trace of each behaviour below.
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const FILES = {
  'App.csproj': CSPROJ,
  'Ctl.cs': 'namespace Demo;\npublic sealed partial class Ctl(IDep dep) { public void Run() { dep.Go(); } }\npublic interface IDep { void Go(); }\n',
  'Ctl.Items.cs': 'namespace Demo;\npublic sealed partial class Ctl { public void Items() { Run(); } }\n',
  'A.cs': [
    'using System.Collections.Generic;', 'using System.Linq;', 'namespace Demo;',
    'public static class Ext', '{',
    '    public static List<int> Flat(this IEnumerable<int> x) => x.ToList();',
    '    public static List<int> Done(this List<int> x) => x;', '}',
    'public class A', '{',
    '    public List<int> Plain(string[] xs)', '    {',
    '        return xs', '            .Select(s => s.Length)', '            .Flat()', '            .Done();', '    }',
    '    public List<int> Nullable(string[]? xs)', '    {',
    '        return xs?', '            .Select(s => s.Length)', '            .Flat()', '            .Done();', '    }', '}', '',
  ].join('\n'),
  'P.cs': [
    'namespace Demo;', 'public interface IDepP { int Get(); }', 'public interface IApi { int Use(); }',
    'public sealed class Svc(IDepP dep) : IApi', '{',
    '    public const int Limit = 5;', '    private static string Label() => "x";',
    '    public int Use() { return dep.Get(); }', '    public int Unrelated() { return Limit + Label().Length; }', '}', '',
  ].join('\n'),
}

describe('C# answers (#708, #710, #718)', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR7600 a partial class is located at the part with its header, whichever part is read first', () => {
    const found = (tool(dataDir, 'find_symbols', { text: 'Ctl', kinds: ['class'] }).data.symbols as Array<{ qualified_name: string; path: string; start_line: number }>)
    expect(found.map((s) => [s.qualified_name, s.path, s.start_line])).toEqual([['Demo.Ctl', 'Ctl.cs', 2]])
  })

  it('FR7601 the path of any part of a partial class names it', () => {
    const at = (path: string) => (tool(dataDir, 'get_symbol', { symbol_id: { name: 'Demo.Ctl', path } }).data as { symbol: { qualified_name: string; path: string } }).symbol
    expect([at('Ctl.Items.cs').qualified_name, at('Ctl.Items.cs').path]).toEqual(['Demo.Ctl', 'Ctl.cs'])
    expect(at('Ctl.cs')).toEqual(at('Ctl.Items.cs'))
    expect((tool(dataDir, 'get_symbol', { symbol_id: { name: 'Ctl', path: 'Ctl.Items.cs' } }).data as { symbol: { qualified_name: string } }).symbol.qualified_name).toBe('Demo.Ctl')
    expect(() => tool(dataDir, 'get_symbol', { symbol_id: { name: 'Demo.Nope', path: 'Ctl.Items.cs' } })).toThrow(/no symbol named Demo.Nope/)
  })

  it('FR7602 each call of a multi-line chain is cited at the line of its own name', () => {
    withSnapshot(dataDir, (db) => {
      const calls = rows(db, 'calls').filter((r) => (r.from === 'Demo.A.Plain' || r.from === 'Demo.A.Nullable') && /Flat|Done/.test(String(r.to)))
      expect(calls.map((r) => [r.from, r.to, r.line])).toEqual([
        ['Demo.A.Nullable', 'Demo.Ext.Done', 23], ['Demo.A.Nullable', 'Demo.Ext.Flat', 22],
        ['Demo.A.Plain', 'Demo.Ext.Done', 16], ['Demo.A.Plain', 'Demo.Ext.Flat', 15],
      ])
    })
  })

  it('FR7603 a type injected through a primary constructor is a dependency of the class and of the members that use it, not of every member', () => {
    const impact = tool(dataDir, 'analyze_impact', { subject_ids: [{ name: 'Demo.IDepP', path: 'P.cs' }] }).data as { dependents: Array<{ qualified_name: string }> }
    // IApi.Use is the member Svc.Use implements, reached upward as before.
    expect(impact.dependents.map((d) => d.qualified_name).sort()).toEqual(['Demo.IApi.Use', 'Demo.Svc', 'Demo.Svc.Use'])
  })
})
