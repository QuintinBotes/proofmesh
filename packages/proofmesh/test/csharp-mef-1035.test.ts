import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool } from './helpers.js'

// #1035: MEF [Export] / [ImportingConstructor] as registrations and injections.
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const CODE = `namespace M
{
    public class ExportAttribute : System.Attribute { public ExportAttribute() {} public ExportAttribute(System.Type t) {} }
    public interface IFoo {} public interface IBar {} public interface IBaz {} public interface IOther {}
    [Export(typeof(IFoo))]
    public class Foo : IFoo
    {
        public Foo() {}
        public Foo(IOther o) {}
        [ImportingConstructor] public Foo(IBar b) {}
    }
    [ExportLanguageService(typeof(IBar), "C#"), ExportMetadata("a", 1)]
    public class Bar : IBar {}
    [Export]
    public class Baz {}
    [Export(typeof(IOther))] public class Other : IOther {}
}
`
const rels = (name: string, type: string, dataDir: string) =>
  (tool(dataDir, 'get_relationships', { subject_id: { name, path: 'a/Code.cs' }, direction: 'out', types: [type], envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)

describe('C# MEF (#1035)', () => {
  it('FR10630 FR10631 FR10632 FR10633 FR10634 exports register and the importing constructor injects', async () => {
    const { dataDir } = await indexedRepo({ 'a/a.csproj': CSPROJ, 'a/Code.cs': CODE })
    expect(rels('Foo', 'registered_as', dataDir)).toEqual(['M.IFoo'])
    expect(rels('Bar', 'registered_as', dataDir)).toEqual(['M.IBar'])
    expect(rels('Baz', 'registered_as', dataDir)).toEqual(['M.Baz'])
    expect(rels('Foo', 'injects', dataDir)).toEqual(['M.IBar'])
  }, 240000)

  it('FR10635 the C# adapter is 0.1.23 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1023)
  })
})
