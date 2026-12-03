import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

// #855: C# members under #if were dropped without build trust, and the answer said nothing. Expectations are hand-written from the files below. FR9134 is the traceability entry and changelog line of FR9130 to FR9133.
const project = (defines: string) => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework>${defines}</PropertyGroup><ItemGroup><Compile Include="..\\Shared\\Ext.cs" Link="Ext.cs" /></ItemGroup></Project>`
const files: Record<string, string> = {
  'Shared/Ext.cs': 'namespace Shared;\npublic static class Ext\n{\n    public static int Base(this string s) => 1;\n#if WORKSPACE\n    public static int Sync(this string s) => 2;\n#endif\n}\n',
  'Shared/Other.cs': 'namespace Shared;\npublic static class Other\n{\n    public static int Kept(this string s) => 1;\n#if NEVER_DEFINED\n    public static int Hidden(this string s) => 2;\n#endif\n}\n',
  'A/A.csproj': project('<DefineConstants>$(DefineConstants);WORKSPACE</DefineConstants>'),
  'A/Use.cs': 'using Shared;\nnamespace A;\npublic class Use { public int Go() => "x".Sync(); }\n',
}
const repo = indexedRepo(files)
const names = async (text: string) => {
  const { dataDir } = await repo
  return (tool(dataDir, 'find_symbols', { text }).data as { symbols: Array<{ qualified_name: string }> }).symbols.map((s) => s.qualified_name)
}

describe('FR9130 FR9131 FR9132 FR9133 C# code under #if is read where a project defines the symbol, and said to be skipped where none does', () => {
  it('FR9130 a member under #if WORKSPACE is found without build trust, and its call site resolves', async () => {
    expect(await names('Sync')).toEqual(['Shared.Ext.Sync'])
    const { dataDir } = await repo
    const calls = withSnapshot(dataDir, (db) => db.prepare("select count(*) from assertion where type = 'calls' and resolution = 'resolved' and target_id in (select id from symbol where name = 'Sync')").pluck().get())
    expect(calls).toBe(1)
  })

  it('FR9130 a member under a symbol no project defines is not read', async () => {
    expect(await names('Hidden')).toEqual([])
    expect(await names('Kept')).toEqual(['Shared.Other.Kept'])
  })

  it('FR9131 only the file with a skipped region has partial symbols', async () => {
    const { dataDir } = await repo
    const rows = withSnapshot(dataDir, (db) => db.prepare("select path, json_extract(capabilities, '$.symbols') as s from file where path like '%.cs' order by path").all())
    expect(rows).toEqual([{ path: 'A/Use.cs', s: 'complete' }, { path: 'Shared/Ext.cs', s: 'complete' }, { path: 'Shared/Other.cs', s: 'partial' }])
  })

  it('FR9132 the answer names the file whose conditional code was not read', async () => {
    const { dataDir } = await repo
    const limits = tool(dataDir, 'find_symbols', { text: 'Hidden' }).limitations.filter((l) => l.includes('symbols only in part'))
    expect(limits).toHaveLength(1)
    expect(limits[0]).toContain('1 indexed file lists symbols only in part')
    expect(limits[0]).toContain('missing, not absent: Shared/Other.cs.')
  })

  it('FR9132 a snapshot with no skipped region carries no such line', async () => {
    const { dataDir } = await indexedRepo({ ...files, 'Shared/Other.cs': files['Shared/Ext.cs']!.replace('Ext', 'Other').replace('Sync', 'Kept') })
    expect(tool(dataDir, 'find_symbols', { text: 'Kept' }).limitations.filter((l) => l.includes('symbols only in part'))).toEqual([])
  })

  it('FR9133 the C# adapter is version 0.1.13 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1013)
  })
})
