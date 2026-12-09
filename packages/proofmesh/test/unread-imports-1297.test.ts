import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir, withSnapshot } from './helpers.js'

// #1297: a file no adapter reads that is prose, data or binary cannot import code, so its imports are unsupported, not not_run.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const fresh = (repo: string) => { const d = tmpDir('pm-1297-'); for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const write = (repo: string, p: string, text: string | Buffer) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
}
const imports = (d: string) => withSnapshot(d, (db) => Object.fromEntries((db.prepare("select path, json_extract(capabilities, '$.imports') as imports from file where disposition = 'unsupported' order by path").all() as Array<{ path: string; imports: string }>).map((r) => [r.path, r.imports])))

describe('#1297 an unread file that cannot import code says so', () => {
  it('FR12330 FR12331 FR12332 FR12333 prose, data and binary files have imports unsupported, unread source keeps not_run, warm equals cold', () => {
    const repo = tmpDir('pm-1297-repo-')
    write(repo, 'src/main.ts', 'export const a = 1;\n')
    write(repo, 'README.md', '# Acme widgets\n')
    write(repo, 'notes.txt', 'plain text\n')
    write(repo, 'ci/config.yml', 'jobs: {}\n')
    write(repo, 'data/widgets.csv', 'id,name\n1,widget\n')
    write(repo, 'assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))
    write(repo, 'tools/gen.hs', 'main = putStrLn "widget"\n')
    const warm = fresh(repo)
    same(warm, repo)
    expect(imports(warm)).toEqual({
      'README.md': 'unsupported', 'assets/logo.png': 'unsupported', 'ci/config.yml': 'unsupported', 'data/widgets.csv': 'unsupported', 'notes.txt': 'unsupported', 'tools/gen.hs': 'not_run',
    })
    write(repo, 'README.md', '# Acme widgets\n\nMore.\n')
    write(repo, 'src/main.ts', 'export const a = 2;\n')
    same(warm, repo)
    expect(imports(warm)['README.md']).toBe('unsupported')
  }, 600_000)
})
