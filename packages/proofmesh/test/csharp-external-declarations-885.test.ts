// A library call keeps the declared signatures, overloads and documentation summary of its external symbol (#885): FR9520 to FR9529.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedDataDir, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

const CALLER = `public class Caller
{
    public string Join() => System.IO.Path.Combine("a", "b");
    public string Again() => System.IO.Path.Combine("a", "b", "c");
    public string Format() => string.Format("{0}", 1);
}
`
let d: string
type Declaration = { signature: string; doc?: string }
const externalId = (name: string) => withSnapshot(d, (db) => (db.prepare('select id from external_symbol where name = ?').get(name) as { id: string }).id)

beforeAll(async () => {
  const repo = fs.realpathSync(tmpDir('pm-external-885-'))
  fs.writeFileSync(path.join(repo, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n')
  fs.writeFileSync(path.join(repo, 'Caller.cs'), CALLER)
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0)
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 600000)

describe('FR9520 FR9521 get_symbol on an external symbol answers its declared signatures and documentation', () => {
  it('Path.Combine lists each overload, sorted, with the summary of the reference pack documentation', () => {
    const external = tool(d, 'get_symbol', { symbol_id: externalId('System.IO.Path.Combine') }).data.external as { qualified_name: string; declarations: Declaration[]; declaration_count?: number }
    expect(external.qualified_name).toBe('System.Runtime:System.IO.Path.Combine')
    const signatures = external.declarations.map((x) => x.signature)
    expect(signatures).toEqual([...signatures].sort())
    expect(signatures).toContain('public static string Path.Combine(string path1, string path2)')
    expect(signatures).toContain('public static string Path.Combine(string path1, string path2, string path3)')
    expect(external.declarations.find((x) => x.signature.endsWith('(string path1, string path2)'))!.doc).toMatch(/^Combines two strings into a path\.?$/)
    expect(external.declaration_count).toBeUndefined()
  })

  it('FR9522 a member with more overloads than the bound lists the first eight and counts them all', () => {
    const external = tool(d, 'get_symbol', { symbol_id: externalId('string.Format') }).data.external as { declarations: Declaration[]; declaration_count: number }
    expect(external.declarations).toHaveLength(8)
    expect(external.declaration_count).toBeGreaterThan(8)
    for (const x of external.declarations) { expect(x.signature.length).toBeLessThanOrEqual(400); expect((x.doc ?? '').length).toBeLessThanOrEqual(400) }
  })

  it('FR9523 a snapshot row holds the declarations once, the repeated use of Path.Combine carries none, and the id answers in lean text too', () => {
    expect(withSnapshot(d, (db) => db.prepare("select count(*) from external_symbol where name = 'System.IO.Path.Combine'").pluck().get())).toBe(1)
    const lean = tool(d, 'get_symbol', { symbol_id: externalId('System.IO.Path.Combine'), envelope: 'lean' }) as unknown as { text: string }
    expect(lean.text).toContain('Path.Combine(string path1, string path2)')
  })
})

describe('FR9524 get_relationships names the declarations on the external end of a call', () => {
  it('an outbound call with include_external carries the signatures and docs of the callee', () => {
    const caller = withSnapshot(d, (db) => db.prepare("select id from symbol where qualified_name = 'Caller.Join'").pluck().get() as string)
    const rel = tool(d, 'get_relationships', { subject_id: caller, direction: 'out', include_external: true }).data.relationships as Array<{ other: { kind: string; name?: string; declarations?: Declaration[] } }>
    const call = rel.find((r) => r.other.kind === 'external' && r.other.name === 'System.IO.Path.Combine')!
    expect(call.other.declarations!.length).toBeGreaterThanOrEqual(4)
  })
})

describe('FR9525 the adapter version moves with what its output means', () => {
  it('is 0.1.16 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1016)
  })
})

describe('FR9526 every requirement is traced and told', () => {
  it('has a traceability entry for each of FR9520 to FR9526 and a line in the changelog', () => {
    const items = (JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')) as { items: Record<string, string[]> }).items
    for (let n = 9520; n <= 9526; n++) expect(items[`FR${n}`], `FR${n}`).toContain('packages/proofmesh/test/csharp-external-declarations-885.test.ts')
    expect(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')).toContain('(#885; FR9520 to FR9526)')
  })
})
