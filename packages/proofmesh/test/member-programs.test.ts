import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, FIXTURE, indexedDataDir, tmpDir, withSnapshot } from './helpers.js'

// #751 FR8045 (the entries and the changelog line): an uninstalled pnpm workspace whose packages each have a tsconfig and import each other
// by name in a ring loads in time that follows its size, with imports by member name still resolved.
type Files = Record<string, string | object>
function repo(files: Files): string {
  const r = tmpDir('pm-members-')
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r, f)), { recursive: true })
    fs.writeFileSync(path.join(r, f), typeof body === 'string' ? body : JSON.stringify(body))
  }
  return r
}
const TSCONFIG = { compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', noEmit: true }, include: ['src'] }
/** P packages in a ring, each importing the next two by name: the shape of the issue's repository, small. */
function ring(P: number): Files {
  const out: Files = { 'package.json': { name: 'root', private: true }, 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n" }
  for (let p = 0; p < P; p++) {
    const deps = [(p + 1) % P, (p + 2) % P]
    out[`packages/p${p}/package.json`] = { name: `@acme/p${p}`, main: 'src/index.ts', types: 'src/index.ts' }
    out[`packages/p${p}/tsconfig.json`] = TSCONFIG
    out[`packages/p${p}/src/index.ts`] = "export * from './make'\nexport * from './other'\n"
    out[`packages/p${p}/src/make.ts`] = `${deps.map((q) => `import { make${q} } from '@acme/p${q}'`).join('\n')}\nexport function make${p}(n: number): number { return n > 9 ? n : make${deps[0]}(n + 1) + make${deps[1]}(n + 2) }\n`
    out[`packages/p${p}/src/other.ts`] = `export function other${p}(): number { return ${p} }\n`
  }
  return out
}
const calls = (dataDir: string) => withSnapshot(dataDir, (db) => db.prepare("select s.qualified_name as caller, a.resolution, t.qualified_name as target from assertion a join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id where a.type = 'calls' order by 1, 3").all() as Array<{ caller: string; resolution: string; target: string | null }>)

describe('#751 workspace members are read once, not once per package that reaches them', () => {
  it('FR8040 every call into another member of a ring of per-package tsconfigs resolves to that member\'s source', async () => {
    const { dataDir } = await indexedDataDir(repo(ring(6)))
    const rows = calls(dataDir).filter((c) => c.caller.includes(':make'))
    expect(rows).toHaveLength(12)
    expect(rows.every((c) => c.resolution === 'resolved')).toBe(true)
    expect(rows.find((c) => c.caller === 'packages/p5/src/make:make5')).toBeDefined()
    expect(rows.filter((c) => c.caller === 'packages/p5/src/make:make5').map((c) => c.target)).toEqual(['packages/p0/src/make:make0', 'packages/p1/src/make:make1'])
  }, 120000)

  it('FR8041 FR8042 configurations with the same options share one program; different options keep their own', async () => {
    const r = repo({
      'package.json': { name: 'root', private: true }, 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/a/package.json': { name: 'a' }, 'packages/a/tsconfig.json': TSCONFIG,
      // A script: its function is global to the program that holds it.
      'packages/a/src/globals.ts': 'function sharedHelper(): number { return 1 }\n',
      'packages/b/package.json': { name: 'b' }, 'packages/b/tsconfig.json': TSCONFIG,
      'packages/b/src/use.ts': 'export const viaB = () => sharedHelper()\n',
      'packages/c/package.json': { name: 'c' }, 'packages/c/tsconfig.json': { ...TSCONFIG, compilerOptions: { ...TSCONFIG.compilerOptions, strict: false } },
      'packages/c/src/use.ts': 'export const viaC = () => sharedHelper()\n',
    })
    const { dataDir } = await indexedDataDir(r)
    const rows = calls(dataDir)
    expect(rows.find((c) => c.caller.endsWith(':viaB'))).toMatchObject({ resolution: 'resolved', target: 'packages/a/src/globals:sharedHelper' })
    expect(rows.find((c) => c.caller.endsWith(':viaC'))).toMatchObject({ resolution: 'unresolved' })
  }, 120000)

  it('FR8043 in an import cycle a body edit re-analyses its own file alone, and a signature edit the files that name it, as a clean index', () => {
    const r = repo(ring(4))
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', r]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const index = (data: string) => {
      const out = cli(['--data-dir', data, 'index', r])
      expect(out.status, out.stderr).toBe(0)
      const reuse = /reused the facts of (\d+) of (\d+) files/.exec(out.stdout)
      return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(out.stdout)![1]!, analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : -1 }
    }
    const cold = () => { const c = tmpDir(); for (const args of [['init'], ['repo', 'add', r]]) cli(['--data-dir', c, ...args]); return index(c).id }
    index(d)
    const edit = (p: string, from: string, to: string) => fs.writeFileSync(path.join(r, p), fs.readFileSync(path.join(r, p), 'utf8').replace(from, to))
    edit('packages/p0/src/other.ts', 'return 0', 'return 0 + 1')
    let warm = index(d)
    expect(warm.analysed).toBe(1)
    expect(warm.id).toBe(cold())
    // make0 is named by p2 and p3 (the two packages before it in the ring) and declared in p0: those three files, not the other.ts files.
    edit('packages/p0/src/make.ts', 'make0(n: number)', 'make0(n: number, m = 0)')
    warm = index(d)
    expect(warm.analysed).toBe(3)
    expect(warm.id).toBe(cold())
  }, 300000)

  it('FR8044 a load stopped for memory with a sampled peak under the budget says it ran out of memory under the budget, never that it needed less than it', () => {
    const d = tmpDir()
    cli(['--data-dir', d, 'init']); cli(['--data-dir', d, 'repo', 'add', FIXTURE])
    const r = cli(['--data-dir', d, 'index', FIXTURE], { PROOFMESH_TS_ADAPTER: path.join(import.meta.dirname, 'fake-adapters', 'oom-at-load.mjs'), PROOFMESH_ADAPTER_MEMORY_MB: '4096', PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS: '50' })
    expect(r.stdout).toMatch(/adapter typescript ran out of memory loading the project under its memory budget of 4096 MB \(highest sampled peak (\d+|unknown) MB\).*with no restart.*--memory-mb <MB above 4096>/)
    expect(r.stdout).not.toMatch(/needed \d+ MB to load the project/)
  }, 120000)
})
