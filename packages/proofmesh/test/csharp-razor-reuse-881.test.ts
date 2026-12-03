import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256 } from '../src/core/hash.js'
import { AdapterProcess } from '../src/indexer/adapter-host.js'
import { fileKeys, splitByFile } from '../src/indexer/fact-cache.js'
import { BUILT_IN } from '../src/indexer/languages.js'
import { cli, indexedDataDir, indexedRepo, ROOT, tmpDir } from './helpers.js'

// #881: a .razor file names a component by its tag, which no C# token spells, so a file that adds or removes a component must re-analyse the
// files that render it, and only those. Each case compares the files' keys and facts of a cold run before and after the change; FR9650 is
// traced to this file in policy/traceability.json.
const web = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>'
const files: Record<string, string> = {
  'App/App.csproj': web,
  'App/Parent.razor': '<Late Title="x" />\n<p>@Name()</p>\n@code { string Name() => "p"; }\n',
  'App/Other.razor': '<h1>@Name()</h1>\n@code { string Name() => "o"; }\n',
  'App/Plain.cs': 'namespace App;\npublic class Plain { public int Run() => 1; }\n',
}
const language = (p: string) => (p.endsWith('.cs') ? 'csharp' : /\.(razor|cshtml)$/.test(p) ? 'razor' : 'csharp-config')

async function analysed(source: Record<string, string>): Promise<Map<string, { key: string; facts: string }>> {
  const dir = tmpDir('pm-razor-reuse-')
  for (const [p, text] of Object.entries(source)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text) }
  const list = Object.keys(source).sort().map((p) => ({ path: p, content_hash: sha256(source[p]!), language: language(p) }))
  const hashOf = new Map(list.map((f) => [f.path, f.content_hash]))
  const sources = list.filter((f) => f.language !== 'csharp-config').map((f) => f.path)
  const adapter = new AdapterProcess(BUILT_IN.find((a) => a.id === 'csharp')!.entry()!)
  try {
    const init = await adapter.initialize({ protocol_version: '1.6', workspace: dir, repository_root: dir, analysis_mode: 'no_execution', files: list, config: { unit_fingerprints: true } })
    const facts = splitByFile(await adapter.analyze(sources), sources)
    const keys = fileKeys({ repository: 'r', adapter: init.adapter, analysisMode: 'no_execution', config: {}, externalInputs: init.external_inputs ?? [], configs: list.filter((f) => f.language === 'csharp-config').map((f) => ({ path: f.path, hash: f.content_hash })), sources, units: init.units, hashOf: (p) => hashOf.get(p) })
    return new Map(sources.map((p) => [p, { key: keys.get(p)!, facts: JSON.stringify(facts.get(p)) }]))
  } finally {
    await adapter.shutdown()
    fs.rmSync(dir, { recursive: true })
  }
}

/** The files whose key changes when `changed` is applied, and those whose facts do; a file whose key is unchanged is replayed, so its facts must not change. */
async function change(changed: Record<string, string | null>) {
  const was = await analysed(files)
  const next = { ...files }
  for (const [p, text] of Object.entries(changed)) if (text === null) delete next[p]; else next[p] = text
  const after = await analysed(next)
  const others = [...after].filter(([p]) => was.has(p) && !(p in changed))
  const again = others.filter(([p, a]) => a.key !== was.get(p)!.key).map(([p]) => p).sort()
  const moved = others.filter(([p, a]) => a.facts !== was.get(p)!.facts).map(([p]) => p).sort()
  expect(moved.filter((p) => !again.includes(p)), 'a replayed file would hold facts a cold index does not give').toEqual([])
  return { again, moved }
}

describe('FR9650 a .razor file that adds or removes a component re-analyses the files that render it (#881)', () => {
  it('the component a tag names is added: the file that has the tag is analysed again, and it is the only file whose facts change', async () => {
    const { again, moved } = await change({ 'App/Late.razor': '<span>@Title</span>\n@code { [Parameter] public string Title { get; set; } = ""; }\n' })
    expect(again).toContain('App/Parent.razor')
    expect(moved).toEqual(['App/Parent.razor'])
  }, 120000)

  it('and removed again', async () => {
    const withLate = { 'App/Late.razor': '<span>x</span>\n' }
    const added = await analysed({ ...files, ...withLate })
    const removed = await analysed(files)
    expect([...removed].filter(([p, a]) => added.has(p) && a.key !== added.get(p)!.key).map(([p]) => p)).toContain('App/Parent.razor')
  }, 120000)

  it('a component no tag names re-analyses no other file', async () => {
    expect(await change({ 'App/Quiet.razor': '<p>quiet</p>\n@code { int n = 1; }\n' })).toEqual({ again: [], moved: [] })
  }, 120000)

  it('an edit inside a method body of a component re-analyses no other file', async () => {
    expect(await change({ 'App/Other.razor': '<h1>@Name()</h1>\n@code { string Name() => "changed"; }\n' })).toEqual({ again: [], moved: [] })
  }, 120000)
})

// FR9653: the facts of a .razor file come from its generated tree, so a patched index must seal what a clean index of the edited tree does.
describe('FR9653 an index after an edit of a .razor file seals what a clean index of the same tree seals (#881)', () => {
  const fixture = path.join(ROOT, 'fixtures', 'cs-razor', 'repo')
  const tree = Object.fromEntries((fs.readdirSync(fixture, { recursive: true }) as string[]).filter((p) => fs.statSync(path.join(fixture, p)).isFile()).map((p) => [p, fs.readFileSync(path.join(fixture, p), 'utf8')]))
  const LIST = 'Shop.Web/Pages/OrderList.razor', ROW = 'Shop.Web/Components/OrderRow.razor'
  const dump = (dataDir: string, snapshotId: string) => {
    const result = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }

  it('after an edit that moves lines, one inside a method body, and a new component a tag then names', async () => {
    const { repo, dataDir } = await indexedRepo(tree)
    const edit = async (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
      fs.writeFileSync(path.join(repo, file), text)
      const result = cli(['--data-dir', dataDir, 'index', repo])
      expect(result.status, result.stderr).toBe(0)
      const clean = await indexedDataDir(repo)
      expect(dump(dataDir, /snapshot (snap_\w+) /.exec(result.stdout)![1]!)).toBe(dump(clean.dataDir, clean.snapshotId))
    }
    await edit(LIST, '<h2>Moved</h2>\n' + tree[LIST]!)
    await edit(ROW, tree[ROW]!.replace('await OnSaved.InvokeAsync();', 'await OnSaved.InvokeAsync();\n        await Service.CountAsync();'))
    await edit('Shop.Web/Components/Late.razor', '<span>@Title</span>\n@code { [Parameter] public string Title { get; set; } = ""; }\n')
    await edit(LIST, '<h2>Moved</h2>\n<Late Title="x" />\n' + tree[LIST]!)
  }, 400000)
})
