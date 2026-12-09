import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256 } from '../src/core/hash.js'
import { replayFacts } from '../src/indexer/fact-cache.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { runTool } from '../src/query/tools.js'
import { cli, FIXTURE, tmpDir, tool } from './helpers.js'

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim()
const MAGIC = 'proofmesh-snapshot 0.2\n'

let shared: { origin: string; a: string; file: string } | undefined

/** The fixture as a git repository, indexed and exported from its own data directory; then a clone of it, registered in a fresh one. */
function exported(extra?: Record<string, string>, setup?: (dataDir: string) => void) {
  const source = extra || setup ? build(extra ?? {}, setup ?? (() => {})) : (shared ??= build({}, () => {}))
  const clone = path.join(fs.realpathSync(tmpDir('pm-xfer-clone-')), 'repo')
  execFileSync('git', ['clone', '-q', source.origin, clone])
  const b = tmpDir('pm-xfer-b-')
  expect(cli(['--data-dir', b, 'init']).status).toBe(0)
  expect(cli(['--data-dir', b, 'repo', 'add', clone]).status).toBe(0)
  return { ...source, clone, b }
}

function build(extra: Record<string, string>, setup: (dataDir: string) => void) {
  const origin = fs.realpathSync(tmpDir('pm-xfer-origin-'))
  fs.cpSync(FIXTURE, origin, { recursive: true })
  for (const [p, text] of Object.entries(extra)) fs.writeFileSync(path.join(origin, p), text)
  git(origin, 'init', '-q')
  git(origin, 'add', '-A')
  git(origin, 'commit', '-q', '-m', 'fixture')
  const a = tmpDir('pm-xfer-a-')
  expect(cli(['--data-dir', a, 'init']).status).toBe(0)
  setup(a)
  expect(cli(['--data-dir', a, 'repo', 'add', origin]).status).toBe(0)
  const indexed = cli(['--data-dir', a, 'index', origin])
  expect(indexed.status, indexed.stderr).toBe(0)
  const file = path.join(tmpDir('pm-xfer-file-'), 's.pms')
  const out = cli(['--data-dir', a, 'snapshot', 'export', origin, '--out', file])
  expect(out.status, out.stderr).toBe(0)
  return { origin, a, file }
}

/** The data directory's snapshots, sealed files and current pointers: what a refused import must leave as it was. */
function state(dataDir: string) {
  const c = Catalog.open(dataDir)
  try {
    return { snapshots: c.db.prepare('select id, state from snapshot order by id').all(), current: c.currentSnapshotIds(), sealed: fs.readdirSync(path.join(dataDir, 'snapshots')).sort(), staging: fs.readdirSync(path.join(dataDir, 'staging')) }
  } finally {
    c.close()
  }
}

/** Rewrites an export with its snapshot changed by `edit`, and every hash recomputed so the file is self-consistent: what a forger could write. */
function forge(file: string, edit: (db: Database.Database) => void, manifestEdit: (m: Record<string, any>) => void = () => {}): string {
  const bytes = fs.readFileSync(file)
  const nl = bytes.indexOf(0x0a, MAGIC.length)
  const manifest = JSON.parse(bytes.subarray(MAGIC.length, nl).toString('utf8'))
  const dir = tmpDir('pm-xfer-forge-'), db = path.join(dir, 'x.db')
  const trailer = bytes.subarray(nl + 1 + manifest.store.bytes)
  fs.writeFileSync(db, bytes.subarray(nl + 1, nl + 1 + manifest.store.bytes))
  const h = new Database(db)
  edit(h)
  h.close()
  const store = fs.readFileSync(db)
  const { manifest_sha256: _, ...body } = manifest
  body.store = { sha256: sha256(store), bytes: store.length }
  manifestEdit(body)
  const out = path.join(dir, 'forged.pms')
  fs.writeFileSync(out, Buffer.concat([Buffer.from(MAGIC + JSON.stringify({ ...body, manifest_sha256: sha256(canonicalJson(body)) }) + '\n'), store, trailer]))
  return out
}

const refusal = (r: { status: number | null; stderr: string }) => { expect(r.status).toBe(1); return r.stderr }

describe('FR1080 to FR1085 start from a snapshot built elsewhere for the same commit (#39)', () => {
  it('FR9770 FR9771 FR9772 an export names no user, host or home path and carries no wall-clock time, so the same snapshot exports to the same bytes; --writer names one on request', () => {
    const { a, origin, file } = exported()
    const again = path.join(tmpDir('pm-xfer-again-'), 's.pms')
    expect(cli(['--data-dir', a, 'snapshot', 'export', origin, '--out', again]).status).toBe(0)
    expect(fs.readFileSync(again).equals(fs.readFileSync(file))).toBe(true)
    const manifest = JSON.parse(fs.readFileSync(file).subarray(MAGIC.length, fs.readFileSync(file).indexOf(0x0a, MAGIC.length)).toString('utf8'))
    const c = Catalog.open(a)
    try { expect(manifest.origin.exported_at).toBe(c.snapshot(manifest.snapshot.id)!.published_at) } finally { c.close() }
    const head = fs.readFileSync(file).subarray(0, fs.readFileSync(file).indexOf(0x0a, MAGIC.length)).toString('utf8')
    for (const leak of [os.userInfo().username, os.hostname(), os.homedir()]) expect(head).not.toContain(leak)
    const named = path.join(tmpDir('pm-xfer-named-'), 's.pms')
    expect(cli(['--data-dir', a, 'snapshot', 'export', origin, '--out', named, '--writer', 'ci-build-7']).status).toBe(0)
    expect(JSON.parse(fs.readFileSync(named).subarray(MAGIC.length, fs.readFileSync(named).indexOf(0x0a, MAGIC.length)).toString('utf8')).origin.writer).toBe('ci-build-7')
  })

  it('FR9777 the documented layout reads the store and every object with no Proofmesh code: two lines, store.bytes of SQLite, then objects[] in order', () => {
    const { file } = exported()
    const bytes = fs.readFileSync(file)
    const first = bytes.indexOf(0x0a), second = bytes.indexOf(0x0a, first + 1)
    expect(bytes.subarray(0, first).toString()).toBe('proofmesh-snapshot 0.2')
    const m = JSON.parse(bytes.subarray(first + 1, second).toString('utf8'))
    let at = second + 1
    const store = bytes.subarray(at, at += m.store.bytes)
    expect(sha256(store)).toBe(m.store.sha256)
    for (const part of m.objects) {
      const stored = bytes.subarray(at, at += part.bytes)
      expect(sha256(part.encoding === 'gzip' ? zlib.gunzipSync(stored) : stored)).toBe(part.sha256)
    }
    expect(at).toBe(bytes.length)
    const db = path.join(tmpDir('pm-xfer-layout-'), 'store.db')
    fs.writeFileSync(db, store)
    const h = new Database(db, { readonly: true })
    try { expect(h.prepare('select count(*) from evidence where object_hash is not null').pluck().get()).toBeGreaterThan(0) } finally { h.close() }
  })

  it('FR12340 FR12341 FR12342 FR12343 an export stores each object gzip-compressed, smaller than the object, and imports it back to the same bytes', () => {
    const { a, file, clone, b } = exported()
    const bytes = fs.readFileSync(file)
    const first = bytes.indexOf(0x0a), second = bytes.indexOf(0x0a, first + 1)
    const m = JSON.parse(bytes.subarray(first + 1, second).toString('utf8'))
    expect(m.objects.length).toBeGreaterThan(0)
    expect(m.objects.every((o: { encoding?: string }) => o.encoding === 'gzip')).toBe(true)
    const c = Catalog.open(a)
    let raw = 0
    try { raw = m.objects.reduce((n: number, o: { sha256: string }) => n + fs.statSync(path.join(a, 'objects', 'sha256', o.sha256.slice(0, 2), o.sha256.slice(2, 4), o.sha256)).size, 0) } finally { c.close() }
    expect(m.objects.reduce((n: number, o: { bytes: number }) => n + o.bytes, 0)).toBeLessThan(raw / 2)
    expect(cli(['--data-dir', b, 'snapshot', 'import', clone, file]).status).toBe(0)
    for (const o of m.objects) expect(sha256(fs.readFileSync(path.join(b, 'objects', 'sha256', o.sha256.slice(0, 2), o.sha256.slice(2, 4), o.sha256)))).toBe(o.sha256)
    // A flipped byte in a compressed object is refused, nothing imported.
    const bad = Buffer.from(bytes); bad[bad.length - 20] = bad[bad.length - 20]! ^ 0xff
    const badFile = path.join(tmpDir('pm-xfer-gz-'), 'bad.pms'); fs.writeFileSync(badFile, bad)
    expect(cli(['--data-dir', tmpDir('pm-xfer-gzb-'), 'snapshot', 'import', clone, badFile]).status).not.toBe(0)
  })

  it('FR1080 FR1081 FR1083 FR1084 a clone at the same commit imports the snapshot, answers at once, and every answer says imported with its origin', () => {
    const { origin, a, file, clone, b } = exported()
    // Measure the import process's own CPU time, read as it exits: a busy machine stretches wall-clock time, not the work the import does.
    const probe = path.join(tmpDir('pm-xfer-cpu-'), 'cpu.mjs')
    fs.writeFileSync(probe, `import fs from 'node:fs'\nprocess.on('exit', () => { const c = process.cpuUsage(); fs.writeFileSync(${JSON.stringify(`${probe}.us`)}, String(c.user + c.system)) })\n`)
    const r = cli(['--data-dir', b, 'snapshot', 'import', clone, file], { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${JSON.stringify(probe)}` })
    expect(r.status, r.stderr).toBe(0)
    const seconds = Number(fs.readFileSync(`${probe}.us`, 'utf8')) / 1e6
    expect(seconds, 'seconds of CPU time').toBeLessThanOrEqual(3)
    expect(r.stdout).toMatch(/all \d+ files match the working tree/)
    const here = tool(b, 'find_symbols', { text: 'invoiceTotal' }), there = tool(a, 'find_symbols', { text: 'invoiceTotal' })
    expect((here.data.symbols as unknown[]).length).toBeGreaterThan(0)
    expect(here.data).toEqual(there.data)
    expect(here.snapshot!.id).toBe(there.snapshot!.id)
    expect((here.snapshot as any).imported).toMatchObject({ origin: { repository_id: there.snapshot!.repository_id, repository_name: path.basename(origin), writer: 'proofmesh' }, stale_count: 0 })
    expect((there.snapshot as any).imported).toBeUndefined()
    expect(here.limitations[0]).toMatch(/^imported: snapshot snap_[0-9a-f]+ was built elsewhere \(proofmesh, repository pm-xfer-origin-[^,]+, exported [^)]+\) and imported [^;]+; its facts are only as honest as the data directory that built it\. Every file it read matched the working tree on import\.$/)
    // Evidence comes from the clone's own bytes, so a symbol's source reads and verifies without a re-index.
    const sym = (tool(b, 'get_symbol', { symbol_id: (here.data.symbols as Array<{ id: string }>)[0]!.id }).data as { symbol: { evidence_id: string } }).symbol
    expect((tool(b, 'read_evidence', { evidence_ids: [sym.evidence_id] }).data.evidence as any[])[0]).toMatchObject({ integrity: { status: 'verified' }, text: expect.stringContaining('invoiceTotal') })
    const lean = runTool(b, 'find_symbols', { text: 'invoiceTotal', envelope: 'lean' }).text!
    expect(lean.split('\n')[0]).toMatch(/ current imported$/)
    expect(lean).toContain('# imported: snapshot')
    // An imported snapshot is not exported again under this data directory's name.
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'export', clone, '--out', path.join(tmpDir(), 'again.pms')]))).toMatch(/was imported; export it from the data directory that built it/)
  })

  it('FR1081 FR1083 a file edited before import is published stale and named in every answer; the next index seals a snapshot built here', () => {
    const { file, clone, b } = exported()
    fs.appendFileSync(path.join(clone, 'packages', 'billing', 'src', 'invoice.ts'), '\nexport const edited = 1\n')
    const r = cli(['--data-dir', b, 'snapshot', 'import', clone, file])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/1 of \d+ files differ from the working tree and are stale: packages\/billing\/src\/invoice\.ts;/)
    const env = tool(b, 'find_symbols', { text: 'invoiceTotal' })
    expect((env.snapshot as any).imported.stale_count).toBe(1)
    expect(env.limitations[0]).toMatch(/1 file differed from the working tree on import, so answers about it are stale: packages\/billing\/src\/invoice\.ts\. Index the repository/)
    const imported = env.snapshot!.id
    // Its source is never shown from the snapshot: the clone's bytes differ, so no object was written for the snapshot's hash.
    const stale = (tool(b, 'get_symbol', { symbol_id: (env.data.symbols as Array<{ id: string }>)[0]!.id }).data as { symbol: { evidence_id: string } }).symbol
    expect((tool(b, 'read_evidence', { evidence_ids: [stale.evidence_id] }).data.evidence as any[])[0]).toMatchObject({ integrity: { status: 'unavailable' }, text: null })
    const indexed = cli(['--data-dir', b, 'index', clone])
    expect(indexed.status, indexed.stderr).toBe(0)
    const after = tool(b, 'find_symbols', { text: 'edited' })
    expect(after.snapshot!.id).not.toBe(imported)
    expect((after.snapshot as any).imported).toBeUndefined()
    expect(after.limitations.some((l) => l.startsWith('imported:'))).toBe(false)
    expect((after.data.symbols as Array<{ name: string }>).map((s) => s.name)).toContain('edited')
  })

  it('FR3014 an imported clone reuses the unchanged inputs and produces the same facts as a clean index', () => {
    const { file, clone, b } = exported()
    const source = path.join(clone, 'packages/format/src/currency.ts')
    const before = fs.readFileSync(source, 'utf8')
    fs.writeFileSync(source, before.replace('  return', '  // body edit\n  return'))
    expect(fs.readFileSync(source, 'utf8')).not.toBe(before)
    expect(cli(['--data-dir', b, 'snapshot', 'import', clone, file]).status).toBe(0)
    const indexed = cli(['--data-dir', b, 'index', clone])
    expect(indexed.status, indexed.stderr).toBe(0)
    const reuse = /reused the facts of (\d+) of (\d+) files/.exec(indexed.stdout)
    expect(reuse, indexed.stdout).not.toBeNull()
    expect(Number(reuse![1])).toBe(Number(reuse![2]) - 1)
    const clean = tmpDir()
    for (const args of [['init'], ['repo', 'add', clone], ['index', clone]]) expect(cli(['--data-dir', clean, ...args]).status).toBe(0)
    const snapshot = /snapshot (snap_\w+) published/.exec(indexed.stdout)![1]!
    const dump = (d: string) => cli(['--data-dir', d, 'debug', 'dump', '--normalized', snapshot])
    const actual = dump(b), expected = dump(clean)
    expect([actual.status, expected.status]).toEqual([0, 0])
    expect(actual.stdout).toEqual(expected.stdout)
  })

  it('FR3014 retained snapshots keep their original replay objects after reindex and GC', () => {
    const { origin, a, file, clone, b } = exported({})
    const bytes = fs.readFileSync(file)
    const manifest = JSON.parse(bytes.subarray(MAGIC.length, bytes.indexOf(10, MAGIC.length)).toString())
    const source = path.join(origin, 'packages/format/src/currency.ts')
    fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace('formatAmount', 'printAmount'))
    const archived = path.join(tmpDir(), 'retained.pms')
    for (const args of [['snapshot', 'pin', manifest.snapshot.id], ['index', origin], ['gc', '--keep', '1'], ['snapshot', 'export', origin, '--snapshot', manifest.snapshot.id, '--out', archived]]) {
      const result = cli(['--data-dir', a, ...args])
      expect(result.status, result.stderr).toBe(0)
    }
    expect(cli(['--data-dir', b, 'snapshot', 'import', clone, archived]).status).toBe(0)
    const indexed = cli(['--data-dir', b, 'index', clone])
    expect(indexed.stdout).toMatch(/reused the facts of (\d+) of \1 files/)
  })

  it('FR3014 a second data directory indexing the same checkout clears the imported label', () => {
    const { origin, file } = exported()
    const local = tmpDir()
    for (const args of [['init'], ['repo', 'add', origin], ['snapshot', 'import', origin, file], ['index', origin]]) {
      const result = cli(['--data-dir', local, ...args])
      expect(result.status, result.stderr).toBe(0)
    }
    expect(tool(local, 'find_symbols', { text: 'invoiceTotal' }).snapshot).not.toHaveProperty('imported')
  })

  it('FR3015 explicit source export keeps the sealed bytes readable after the clone edits a file', () => {
    const { origin, a, clone, b } = exported()
    const archive = path.join(tmpDir(), 'with-source.pms')
    expect(cli(['--data-dir', a, 'snapshot', 'export', origin, '--include-source', '--out', archive]).status).toBe(0)
    const p = 'packages/billing/src/invoice.ts'
    const original = fs.readFileSync(path.join(origin, p), 'utf8')
    fs.writeFileSync(path.join(clone, p), '// edited after the snapshot\n')
    const imported = cli(['--data-dir', b, 'snapshot', 'import', clone, archive])
    expect(imported.status, imported.stderr).toBe(0)
    const env = tool(b, 'find_symbols', { text: 'invoiceTotal' })
    expect((env.snapshot as any).imported.stale_count).toBe(1)
    const { id } = (env.data.symbols as { id: string }[])[0]!
    const symbol = tool(b, 'get_symbol', { symbol_id: id }).data.symbol as { evidence_id: string }
    const evidence = tool(b, 'read_evidence', { evidence_ids: [symbol.evidence_id], envelope: 'full' }).data.evidence as { text: string; integrity: { status: string } }[]
    expect(evidence[0]!.integrity.status).toBe('verified')
    expect(evidence[0]!.text).toContain('invoiceTotal')
    expect(original).toContain(evidence[0]!.text)
  })

  it('FR1082 a snapshot of another commit is refused with both commits, and nothing changes', () => {
    const { file, clone, b } = exported()
    fs.writeFileSync(path.join(clone, 'NOTE.md'), 'later\n')
    git(clone, 'add', '-A')
    git(clone, 'commit', '-q', '-m', 'later')
    const before = state(b)
    const err = refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, file]))
    expect(err).toMatch(/snapshot import refused: the snapshot is of commit [0-9a-f]{40}, and .* is at commit [0-9a-f]{40}; nothing changed/)
    expect(state(b)).toEqual(before)
  })

  it('FR1082 a snapshot built by an adapter whose code differs from the one installed here, or that is not installed here, is refused', () => {
    const linelang = path.join(import.meta.dirname, 'fake-adapters', 'linelang.mjs')
    const install = (d: string, entry: string) => expect(cli(['--data-dir', d, 'adapter', 'add', entry, '--id', 'linelang', '--extension', '.fake=linelang']).status).toBe(0)
    const { file, clone, b } = exported({ 'notes.fake': 'alpha\nbeta\n' }, (a) => install(a, linelang))
    const before = state(b)
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, file]))).toMatch(/built by adapters that differ from those here: linelang .*\(not installed here\); nothing changed/)
    expect(state(b)).toEqual(before)
    // The same id and version, one byte of code apart.
    const other = path.join(tmpDir('pm-xfer-adapter-'), 'linelang.mjs')
    fs.writeFileSync(other, fs.readFileSync(linelang, 'utf8') + '\n// rebuilt\n')
    install(b, other)
    const again = state(b)
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, file]))).toMatch(/linelang .*\(its code differs from the one installed here\); nothing changed/)
    expect(state(b)).toEqual(again)
  })

  it('FR1081 a file whose manifest or snapshot bytes do not match its hashes is refused as corrupt, and nothing changes', () => {
    const { file, clone, b } = exported()
    const before = state(b)
    const bytes = fs.readFileSync(file)
    const nl = bytes.indexOf(0x0a, MAGIC.length)
    // One byte of the manifest: a hash inside it, so it stays valid JSON of the right shape.
    const inManifest = Buffer.from(bytes)
    const at = inManifest.indexOf('"manifest_sha256":"') - 3
    inManifest[at] = inManifest[at] === 0x61 ? 0x62 : 0x61
    const m1 = path.join(tmpDir(), 'm.pms')
    fs.writeFileSync(m1, inManifest)
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, m1]))).toMatch(/the file is corrupt: .*; nothing changed/)
    // One byte of the snapshot after the manifest.
    const inStore = Buffer.from(bytes)
    inStore[nl + 5000] = inStore[nl + 5000]! ^ 0xff
    const m2 = path.join(tmpDir(), 's.pms')
    fs.writeFileSync(m2, inStore)
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, m2]))).toMatch(/the file is corrupt: the snapshot bytes do not match the hash in its manifest; nothing changed/)
    const inAttachment = Buffer.from(bytes)
    inAttachment[inAttachment.length - 1] = inAttachment.at(-1)! ^ 1
    const m3 = path.join(tmpDir(), 'attachment.pms')
    fs.writeFileSync(m3, inAttachment)
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, m3]))).toContain('an attached object does not match its digest')
    // Not an export at all.
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, path.join(clone, 'README.md')]))).toMatch(/is not a proofmesh snapshot export of format 0\.1/)
    expect(state(b)).toEqual(before)
  })

  it('FR1081 a self-consistent forgery is still refused: a trigger or view it adds, or an identity it edits, does not pass', () => {
    const { file, clone, b } = exported()
    const before = state(b)
    const trigger = forge(file, (db) => db.exec("create trigger t after insert on meta begin select 1; end"))
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, trigger]))).toMatch(/the snapshot's tables are not those of format 0\.23; nothing changed/)
    const view = forge(file, (db) => db.exec('drop table external_symbol; create view external_symbol as select 1 as id, 2 as module, 3 as name'))
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, view]))).toMatch(/not those of format 0\.23/)
    // An identity edited to claim another adapter no longer hashes to the snapshot's id.
    const identity = forge(file, (db) => {
      const v = JSON.parse((db.prepare("select value from meta where key = 'identity'").get() as { value: string }).value)
      v.resolution = 'forged'
      db.prepare("update meta set value = ? where key = 'identity'").run(JSON.stringify(v))
    })
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, identity]))).toMatch(/the snapshot id does not match its identity/)
    // The manifest's file list must be the snapshot's own.
    const files = forge(file, () => {}, (m) => { m.files['packages/extra.ts'] = 'a'.repeat(64) })
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, files]))).toMatch(/the manifest does not match the snapshot it carries/)
    expect(state(b)).toEqual(before)
  })

  it('FR1081 a replay binding refusal names the adapter, path and mismatched field', () => {
    const { file, clone, b } = exported()
    const before = state(b)
    const forged = forge(file, (db) => {
      const rows = replayFacts(db)
      const row = rows.find(row => row.path === 'packages/billing/src/invoice.ts')!
      row.content = '0'.repeat(64)
      db.prepare("update meta set value = ? where key = 'replay_facts'").run(JSON.stringify(rows))
    })
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, forged]))).toContain(
      'invalid replay binding ["typescript","packages/billing/src/invoice.ts"] (content hash differs from the manifest); nothing changed',
    )
    expect(state(b)).toEqual(before)
  })

  it('FR1081 FR1085 a path or object hash that leaves the repository or the evidence store is refused, and no file it names is read', () => {
    const { file, clone, b } = exported()
    const before = state(b)
    // A secret beside the clone, and a forged file row that names it with its true hash, the manifest rewritten to agree: a later
    // verification run would write it outside its copy of the tree.
    const secret = 'do not read\n', hash = sha256(secret)
    fs.writeFileSync(path.join(path.dirname(clone), 'secret.txt'), secret)
    const escape = forge(file, (db) => {
      db.prepare("insert into file (id, path, content_hash, size, language, disposition, disposition_detail, capabilities) values ('file_escape', '../secret.txt', ?, ?, 'typescript', 'indexed', null, '{}')").run(hash, secret.length)
    }, (m) => { m.files['../secret.txt'] = hash })
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, escape]))).toMatch(/the file is corrupt: it names a file outside the repository: "\.\.\/secret\.txt"; nothing changed/)
    expect(fs.existsSync(path.join(b, 'objects', 'sha256', hash.slice(0, 2), hash.slice(2, 4), hash))).toBe(false)
    // A content hash that is a path out of the evidence store, hidden behind a doc entry that gives the checks the file's true hash.
    const hidden = forge(file, (db) => {
      const f = db.prepare("select path, content_hash from file where content_hash is not null order by path limit 1").get() as { path: string; content_hash: string }
      db.prepare('update file set content_hash = ? where path = ?').run('../../../../../../secret.txt', f.path)
      const docs = JSON.parse((db.prepare("select value from meta where key = 'doc_links'").get() as { value: string } | undefined)?.value ?? '{"docs":{}}')
      docs.docs[f.path] = f.content_hash
      db.prepare("insert or replace into meta (key, value) values ('doc_links', ?)").run(JSON.stringify(docs))
    })
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, hidden]))).toMatch(/the file is corrupt: .*(is not a sha256|two content hashes); nothing changed/)
    const evidence = forge(file, (db) => { db.prepare("update evidence set object_hash = '../../secret' where rowid = (select min(rowid) from evidence)").run() })
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, evidence]))).toMatch(/an evidence object hash is not a sha256; nothing changed/)
    expect(state(b)).toEqual(before)
  })

  it('FR1083 an import never replaces a snapshot the repository already has', () => {
    const { file, clone, b } = exported()
    expect(cli(['--data-dir', b, 'index', clone]).status).toBe(0)
    const before = state(b)
    expect(refusal(cli(['--data-dir', b, 'snapshot', 'import', clone, file]))).toMatch(/already has snapshot snap_[0-9a-f]+, and an import never replaces a local snapshot; nothing changed/)
    expect(state(b)).toEqual(before)
  })
})
