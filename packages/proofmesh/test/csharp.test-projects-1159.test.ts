// FR11383: the entries and the changelog line.
// #1159 from a synthetic repro: helper code in a test project outside a test-named directory is test code.
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

const proj = (body = '', props = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework>${props}</PropertyGroup>${body}</Project>\n`
const helper = (ns: string, cls: string) => `namespace ${ns}; public abstract class ${cls} { protected int OpenIt(Lib.Doc doc) => doc.Open("y"); }\n`
const ref = (extra = '') => `<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" />${extra}</ItemGroup>`
const FILES = {
  'src/Lib/Lib.csproj': proj(),
  'src/Lib/Doc.cs': 'namespace Lib; public class Doc { public int Open(string name) => name.Length; }\n',
  'src/Lib/Prod.cs': 'namespace Lib; public class Prod { public int Run(Doc doc) => doc.Open("x"); }\n',
  // By project file name, in a directory with no test name.
  'src/CSharpTest/Lib.EditorFeatures.UnitTests.csproj': proj(ref()),
  'src/CSharpTest/DocBase.cs': helper('Lib.UnitTests', 'DocBase'),
  // By package reference, with a plain project name.
  'src/Checks/Checks.csproj': proj(ref('<PackageReference Include="xunit" Version="2.9.0" />')),
  'src/Checks/ByPackage.cs': helper('Checks', 'ByPackage'),
  // By property.
  'src/Flagged/Flagged.csproj': proj(ref(), '<IsTestProject>true</IsTestProject>'),
  'src/Flagged/ByFlag.cs': helper('Flagged', 'ByFlag'),
  // A production project nested under a test project's directory is not test code.
  'src/CSharpTest/Nested/Nested.csproj': proj('<ItemGroup><ProjectReference Include="../../Lib/Lib.csproj" /></ItemGroup>'),
  'src/CSharpTest/Nested/Tool.cs': helper('Nested', 'Tool'),
}

describe('FR11380 to FR11383 C# test projects (#1159)', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR11380 FR11381 FR11382 include_tests false lists only production callers; the nearest project decides', () => {
    const callers = (include_tests: boolean) => (tool(dataDir, 'get_relationships', { subject_id: { name: 'Lib.Doc.Open', path: 'src/Lib/Doc.cs' }, direction: 'in', types: ['calls'], include_tests, envelope: 'full' }).data.relationships as Array<{ other: { qualified_name: string } }>)
      .map((r) => r.other.qualified_name).sort()
    expect(callers(false)).toEqual(['Lib.Prod.Run', 'Nested.Tool.OpenIt'])
    expect(callers(true)).toEqual(['Checks.ByPackage.OpenIt', 'Flagged.ByFlag.OpenIt', 'Lib.Prod.Run', 'Lib.UnitTests.DocBase.OpenIt', 'Nested.Tool.OpenIt'])
  })
})
