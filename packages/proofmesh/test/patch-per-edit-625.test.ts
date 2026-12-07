import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'

// The patch's debug line says how many doc links it left; the log reads its level once, as it loads.
vi.hoisted(() => { process.env.PROOFMESH_LOG_LEVEL = 'debug' })

import { indexRepository } from '../src/indexer/coordinator.js'
import { cli, indexedRepo, tmpDir } from './helpers.js'

// #625 FR11580 to FR11585: a one-file Go patch keeps the environment-variable rows and the doc links it does not change instead of writing them
// again, removes the rewritten file's search terms by their keys, reads no other file's filter, metrics or comments, samples the unresolved
// assertions against the copy's sample, and does not hash again a file whose status is the one it had when captured; the snapshot it seals is
// the one a clean index of the same tree seals. FR11580 to FR11585 are the trace; FR11586 lists them.
const FILES: Record<string, string> = {
  'go.mod': 'module example.com/fx\n\ngo 1.22\n',
  'a/a.go': 'package a\n\nimport "os"\n\nfunc Home() string {\n\treturn os.Getenv("PM_HOME") + missing()\n}\n',
  'b/b.go': 'package b\n\nfunc B() int {\n\treturn 1\n}\n',
  'README.md': 'Call `b.B()`, and set `PM_HOME`.\n',
}
// The whole-snapshot forms each pass took before (#625): every environment-variable row cleared, every term and every filter read, every
// file's metrics spans looked for, and every unresolved assertion sorted for the sample.
const WHOLE = [/insert into patch_env select id from assertion where adapter = 'env-vars'/, /delete from term where file_id in \(select value from json_each/,
  /delete from content_bloom where file_id not in/, /select f\.id, f\.path, f\.language, f\.content_hash from file f where f\.content_hash is not null and f\.language in \([^)]*\) and exists/, /indexed by assertion_unresolved_by_site/]

async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const seen = new Set<string>()
  const proto = Database.prototype as unknown as Record<'prepare' | 'exec', (this: Database.Database, sql: string) => unknown>
  const prepare = proto.prepare, exec = proto.exec
  proto.prepare = function (sql) { seen.add(sql.replace(/\s+/g, ' ')); return prepare.call(this, sql) }
  proto.exec = function (sql) { seen.add(sql.replace(/\s+/g, ' ')); return exec.call(this, sql) }
  try { await fn() } finally { proto.prepare = prepare; proto.exec = exec }
  return [...seen]
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#625 a one-file Go patch does no whole-snapshot pass for environment variables, doc links, terms, filters, metrics, the sample or the stability check', () => {
  it('FR11580 FR11581 FR11582 FR11583 FR11584 FR11585 an appended function patches without them, to the snapshot a clean index seals', async () => {
    const written = Date.now()
    const { repo, dataDir, repoId } = await indexedRepo(FILES)
    // A file changed within two seconds of capture is hashed again whatever its status says.
    await new Promise((r) => setTimeout(r, Math.max(0, written + 2500 - Date.now())))
    fs.appendFileSync(path.join(repo, 'b/b.go'), '\nfunc D() int {\n\treturn 4\n}\n')
    // The index reads the repository at its real path (macOS's temporary directory is a link to /private/var).
    const roots = [repo, fs.realpathSync(repo)], read = fs.readFileSync, byPath: string[] = []
    fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { const root = typeof file === 'string' && roots.find((r) => file.startsWith(r + path.sep)); if (root) byPath.push(path.relative(root, file as string)); return (read as (...a: unknown[]) => unknown)(file, ...rest) }) as typeof fs.readFileSync
    const write = process.stderr.write.bind(process.stderr), logged: string[] = []
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => { logged.push(String(chunk)); return (write as (...a: unknown[]) => boolean)(chunk, ...rest) }) as typeof process.stderr.write
    let result: Awaited<ReturnType<typeof indexRepository>> | undefined
    let sql: string[] = []
    try { sql = await statements(async () => { result = await indexRepository(dataDir, repoId) }) } finally { fs.readFileSync = read; process.stderr.write = write }
    expect(result!.patched).toBe(true)
    expect(sql.filter((s) => WHOLE.some((r) => r.test(s)))).toEqual([])
    // Capture reads through a descriptor; after analysis only the edited file, changed within two seconds of capture, is read again by its path.
    // The other captured files keep the status they had when captured. (Configuration and lockfile probes read other paths, not captured files.)
    expect(byPath).toContain('b/b.go')
    expect(byPath.filter((p) => p in FILES && p !== 'b/b.go')).toEqual([])
    const left = /"msg":"patch left doc links as they were","left":(\d+),"written":(\d+)/.exec(logged.join(''))
    expect(left && Number(left[1])).toBeGreaterThan(0)
    expect(left && Number(left[2])).toBe(0)
    const cold = tmpDir('pm-625-cold-')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', cold, ...args]).status).toBe(0)
    const clean = cli(['--data-dir', cold, 'index', repo])
    expect(clean.status, clean.stderr).toBe(0)
    const cleanId = /snapshot (snap_\w+) published/.exec(clean.stdout)![1]!
    expect(result!.snapshotId).toBe(cleanId)
    const text = dump(dataDir, result!.snapshotId)
    expect(text).toBe(dump(cold, cleanId))
    // The rows the patch kept are in the snapshot: the variable, its read, and the README's link to B.
    expect(text).toMatch(/"kind":"env_var","name":"PM_HOME"/)
    expect(text).toMatch(/"type":"mentions"/)
  }, 240000)
})
