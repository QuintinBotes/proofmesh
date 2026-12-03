import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

// #945: a .cshtml view in a project of the plain Microsoft.NET.Sdk (a plugin that copies its views as content) is read, not failed. FR9900 and FR9901; FR9902 is the traceability entry and changelog line.
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n'
const files = {
  'Shop.Plugin/Shop.Plugin.csproj': PROJECT,
  'Shop.Plugin/Models/ConfigModel.cs': 'namespace Shop.Plugin.Models;\npublic class ConfigModel { public string ApiKey { get; set; } = ""; }\n',
  'Shop.Plugin/Views/_ViewImports.cshtml': '@using Shop.Plugin.Models\n',
  'Shop.Plugin/Views/Configure.cshtml': '@model ConfigModel\n<div>@Model.ApiKey</div>\n',
}

describe('FR9900 a .cshtml file of a plain Microsoft.NET.Sdk project is read as Razor at precise:csharp', () => {
  it('fails no file, and cites the model type the view names', async () => {
    const { dataDir } = await indexedRepo(files)
    const rows = tool(dataDir, 'workspace_status').data.languages as Array<{ language: string; files: number; tier: string; dispositions: Record<string, number> }>
    const razor = rows.find((r) => r.language === 'Razor')!
    expect([razor.files, razor.tier, razor.dispositions.indexed, razor.dispositions.failed ?? 0]).toEqual([2, 'precise:csharp', 2, 0])
    withSnapshot(dataDir, (db) => {
      expect(db.prepare("select count(*) as n from file where disposition = 'failed'").get()).toEqual({ n: 0 })
    })
    const refs = (tool(dataDir, 'get_relationships', { subject_id: { name: 'ConfigModel', path: 'Shop.Plugin/Models/ConfigModel.cs' }, types: ['references'], direction: 'in' }).data as unknown as { relationships: Array<{ site: { path: string } }> }).relationships
    expect(refs.map((r) => r.site.path)).toContain('Shop.Plugin/Views/Configure.cshtml')
  }, 240000)

  it('reads the view too when the project lists it as a Content item', async () => {
    const { dataDir } = await indexedRepo({ ...files, 'Shop.Plugin/Shop.Plugin.csproj': PROJECT.replace('</Project>', '<ItemGroup><Content Include="Views\\Configure.cshtml" /></ItemGroup></Project>') })
    withSnapshot(dataDir, (db) => {
      expect(db.prepare("select count(*) as n from file where disposition = 'failed'").get()).toEqual({ n: 0 })
    })
  }, 240000)
})

describe('FR9900 EnableDefaultCompileItems=false keeps an unlisted .cshtml out, and a listed one is read', () => {
  it('reads only the view a Compile item names', async () => {
    const project = PROJECT.replace('</PropertyGroup>', '<EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup><ItemGroup><Compile Include="Models\\ConfigModel.cs" /><Compile Include="Views\\Configure.cshtml" /></ItemGroup>')
    const { dataDir } = await indexedRepo({ ...files, 'Shop.Plugin/Shop.Plugin.csproj': project, 'Shop.Plugin/Views/Other.cshtml': '<div>@Model</div>\n' })
    withSnapshot(dataDir, (db) => {
      const symbols = (path: string) => (db.prepare("select count(*) as n from symbol s join file f on f.id = s.file_id where f.path = ? and s.kind = 'class'").get(path) as { n: number }).n
      expect([symbols('Shop.Plugin/Views/Configure.cshtml'), symbols('Shop.Plugin/Views/Other.cshtml')]).toEqual([1, 0])
    })
  }, 240000)
})

describe('FR9901 a stray .razor file of such a project stays out of its compilation', () => {
  it('is not read as a component', async () => {
    const { dataDir } = await indexedRepo({ ...files, 'Shop.Plugin/Stray.razor': '<p>@Name</p>\n@code { string Name = ""; }\n' })
    withSnapshot(dataDir, (db) => {
      expect(db.prepare("select count(*) as n from symbol s join file f on f.id = s.file_id where f.path = 'Shop.Plugin/Stray.razor'").get()).toEqual({ n: 0 })
    })
  }, 240000)
})

describe('FR9901 the C# adapter version reflects the plain-SDK view reading', () => {
  it('is 0.1.20 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1020)
  })
})
