import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1239: a module with a `declare global` block is seen by every file without an import, but only through that block and the declarations
// it names. An export appended beside it re-analyses the file and its importers; an edit inside the block still reaches every file.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-1239-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** A warm index checked against a cold index of the same tree: how many files' declarations it worked out, and whose facts it reused. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*"pid":(\d+)/g)) started.add(Number(m[1]))
  const id = snapshotOf(r.stdout), cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout)
  expect(dump(warm, id)).toBe(dump(cold, c))
  expect(id).toBe(c)
  fs.rmSync(cold, { recursive: true, force: true })
  const declarations = [...r.stderr.matchAll(/declarations worked out (\d+) of (\d+) files/g)].at(-1)
  const reused = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  return { declarations: declarations && [Number(declarations[1]), Number(declarations[2])], reused: reused && [Number(reused[1]), Number(reused[2])] }
}

describe('FR11920, FR11921, FR11922: a TypeScript module with declare global (#1239)', () => {
  it('FR11920 FR11921 FR11922 an export beside declare global re-analyses its file and importers; an edit inside it reaches every file', () => {
    const repo = fs.realpathSync(tmpDir('pm-1239-repo-'))
    const write = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    write('package.json', '{"name":"flags","version":"1.0.0"}\n')
    write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, lib: ['es2020', 'dom'] } }))
    write('src/AcmeFlag.ts', "export enum AcmeFlag { invoiceFormatterV2 = 'invoiceFormatterV2' }\ndeclare global { interface Window { acmeFlags?: AcmeFlag[] } }\n")
    for (const n of ['a', 'b', 'c']) write(`src/${n}.ts`, `import { AcmeFlag } from './AcmeFlag'\nexport const ${n} = (): boolean => window.acmeFlags?.includes(AcmeFlag.invoiceFormatterV2) ?? false\n`)
    // Files that import nothing: one reads the global, the others do not.
    write('src/reader.ts', 'export function count(): number { return window.acmeFlags?.length ?? 0 }\n')
    for (const n of ['p', 'q', 'r', 's']) write(`src/${n}.ts`, `export function ${n}(x: number): number { return x + 1 }\n`)
    const warm = fresh(repo)
    same(warm, repo)
    // An export appended beside the block: its declarations alone run, and no importer names the export, so every other file's facts are
    // reused (package.json and tsconfig.json are the two files no adapter reads).
    fs.appendFileSync(path.join(repo, 'src/AcmeFlag.ts'), "export function formatInvoice(): string { return '' }\n")
    const appended = same(warm, repo)
    expect(appended.declarations).toEqual([1, 9])
    expect(appended.reused).toEqual([10, 11])
    // An edit inside the block: every file can read Window, so every file's declarations run again.
    write('src/AcmeFlag.ts', fs.readFileSync(path.join(repo, 'src/AcmeFlag.ts'), 'utf8').replace('acmeFlags?: AcmeFlag[]', 'acmeFlags?: AcmeFlag[]; acmeTenant?: string'))
    const inside = same(warm, repo)
    expect(inside.declarations).toEqual([9, 9])
    expect(inside.reused).toEqual([2, 11])
    // An edit to the enum the block names reaches every file too.
    write('src/AcmeFlag.ts', fs.readFileSync(path.join(repo, 'src/AcmeFlag.ts'), 'utf8').replace("invoiceFormatterV2 = 'invoiceFormatterV2'", "invoiceFormatterV2 = 'invoiceFormatterV2', payroll = 'payroll'"))
    expect(same(warm, repo).declarations).toEqual([9, 9])
    fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(warm, { recursive: true, force: true })
  }, 300000)
})
