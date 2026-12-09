import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { sha256File } from '../core/hash.js'
import { ProofmeshError } from '../core/errors.js'
import { readSql } from '../core/schemas.js'
import type { Catalog, SnapshotRow } from './catalog.js'
import { cloneFile, deltaPath, finishCompaction, materialise, readDelta, readThrough, startCompaction, type ChangedKeys } from './delta.js'
export { READ_THROUGH_MAX_BYTES, readThrough } from './delta.js'

export const FORMAT_VERSION = '0.23'

export const stagingDir = (dataDir: string, snapshotId: string) => path.join(dataDir, 'staging', snapshotId)
export const sealedPath = (dataDir: string, snapshotId: string) => path.join(dataDir, 'snapshots', `${snapshotId}.db`)

/** Files the snapshot retained with a content hash. */
export function capturedFileHashes(db: Database.Database): Map<string, string> {
  return new Map(db.prepare("select path, content_hash from file where disposition in ('indexed', 'failed') and content_hash is not null order by path").raw().all() as Array<[string, string]>)
}

export function createStagingStore(file: string): Database.Database {
  fs.rmSync(path.dirname(file), { recursive: true, force: true })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = openStagingStore(file)
  db.exec(readSql(`snapshot-format/${FORMAT_VERSION}.sql`))
  return db
}

/** A staging file that starts as a copy of a sealed snapshot, to be patched (#31); a clone where the file system has them. */
export function cloneStagingStore(from: string, file: string): Database.Database {
  fs.rmSync(path.dirname(file), { recursive: true, force: true })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  cloneFile(from, file)
  readThrough(file)
  fs.chmodSync(file, 0o644)
  const db = openStagingStore(file)
  // A patch's commits leave the write-ahead log alone: a thread copies it into the file beside the later stages (checkpointOnThread), and the
  // seal the rest, where each commit past a thousand pages copied it on the indexing thread, or on the statistics thread the seal waits for (#625).
  db.pragma('wal_autocheckpoint = 0')
  // Its temporary tables (the log of the keys it writes, which a trigger adds to with every row, and the passes' working sets) stay in memory:
  // through a temporary file they were about half of a one-edit patch's symbol and relationship writes (#625). Set before trackChanges makes any.
  db.pragma('temp_store = MEMORY')
  return db
}

/**
 * The secondary indexes are built once after the facts are written, not maintained row by row while 200,000 of them are: the sealed file holds
 * the same indexes either way. `symbol_by_file` stays, since the writer looks module symbols up by it as it goes.
 */
const deferred = (): string[] => readSql(`snapshot-format/${FORMAT_VERSION}.sql`).match(/^CREATE INDEX (?!symbol_by_file )[^;]*;/gm) ?? []
export function deferIndexes(db: Database.Database): void {
  for (const sql of deferred()) db.exec(`drop index if exists ${/^CREATE INDEX (\w+)/.exec(sql)![1]}`)
}
export function restoreIndexes(db: Database.Database, progress?: (done: number, total: number) => void): void {
  const indexes = deferred()
  progress?.(0, indexes.length)
  for (const [i, sql] of indexes.entries()) {
    db.exec(sql.replace('CREATE INDEX', 'CREATE INDEX IF NOT EXISTS'))
    progress?.(i + 1, indexes.length)
  }
}

/** A staging file survives a crash of the indexing process with every committed batch intact, so an interrupted run can resume it. */
export function openStagingStore(file: string): Database.Database {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = OFF')
  db.pragma('cache_size = -65536')
  return db
}

export function fsyncPath(p: string): void {
  const fd = fs.openSync(p, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export function faultPoint(name: string): void {
  if (process.env.PROOFMESH_FAULT_POINT === name) {
    process.stderr.write(JSON.stringify({ level: 'error', msg: 'fault injected', point: name }) + '\n')
    process.exit(70)
  }
}

const compactions = new Set<Promise<void>>()
/** Resolves once every compaction a seal left running has finished; the index command waits for it before it exits. */
export async function settleCompactions(): Promise<void> {
  while (compactions.size) await Promise.all([...compactions])
}

/**
 * Seal a validated staging file and publish it. A crash before the catalog commit leaves the previous pointer in place. The replaced snapshots are compacted after the publish; see `settleCompactions`. `patched` names the
 * snapshot a patched file was copied from and the keys written since (`trackChanges`), so that snapshot's delta reads only those rows.
 */
export async function sealAndPublish(catalog: Catalog, db: Database.Database, staging: string, snapshotId: string, repositoryId: string, keepCurrent = false, patched?: { base: string; keys: ChangedKeys }): Promise<string> {
  db.pragma('journal_mode = DELETE')
  db.close()
  const target = sealedPath(catalog.dataDir, snapshotId)
  // Only the newest snapshot stays a whole file (FR3041): each other whole one of the repository is diffed against this one on another thread, while it is hashed and synced.
  // One that could not be compacted once is not diffed again on every seal (#625), unless it is the snapshot this one replaces, which a revert may have made current again.
  const previous = catalog.currentSnapshot(repositoryId)?.id
  const tried = keepCurrent ? [] : catalog.publishedSnapshots(repositoryId).map((s) => s.id).filter((id) => id !== snapshotId && (id === previous || !fs.existsSync(keptWholeMarker(catalog.dataDir, id))))
  fsyncPath(staging)
  const digest = sha256File(staging)
  fs.chmodSync(staging, 0o444)
  faultPoint('before_rename')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.renameSync(staging, target)
  fsyncPath(path.dirname(target))
  markVerified(catalog.dataDir, snapshotId, digest, target)
  faultPoint('after_rename')
  // An earlier life of this id, kept as a delta, is not the file just sealed.
  fs.rmSync(deltaPath(catalog.dataDir, snapshotId), { force: true })
  catalog.publish(snapshotId, repositoryId, digest, keepCurrent)
  // The publish is complete. Compacting the replaced snapshots (a whole build diffs two large files, a minute or more) runs after it, off the critical path (#1226):
  // a reader sees either the whole file or the finished delta, since the delta is renamed into place before the whole file goes, and a crash leaves the whole file.
  const dataDir = catalog.dataDir
  const run: Promise<void> = Promise.all(tried.map((id) => startCompaction(dataDir, id, snapshotId, [target], id === patched?.base ? patched.keys : undefined))).then((done) => {
    // A snapshot that cannot be compacted stays whole, which costs space and nothing else.
    tried.forEach((id, i) => {
      let compacted = false
      try { compacted = finishCompaction(dataDir, done[i]) } catch { /* kept whole */ }
      if (!compacted && fs.existsSync(sealedPath(dataDir, id))) try { fs.mkdirSync(path.dirname(keptWholeMarker(dataDir, id)), { recursive: true }); fs.writeFileSync(keptWholeMarker(dataDir, id), '') } catch { /* tried again next seal */ }
    })
  }).catch(() => { /* kept whole */ }).finally(() => { compactions.delete(run) })
  compactions.add(run)
  return digest
}

/**
 * Deletes what the cache holds for a snapshot that is no longer published: its Galaxy and its patch side file. Terrain payloads are keyed by
 * their own bytes, not by a snapshot, and are rebuilt when a view asks again, so they all go. Returns how many files went.
 */
export function pruneCache(dataDir: string, published: Set<string>): number {
  const dir = path.join(dataDir, 'cache')
  let n = 0
  const drop = (f: string) => { fs.rmSync(f, { force: true }); n++ }
  if (!fs.existsSync(dir)) return 0
  for (const f of fs.readdirSync(dir)) {
    const id = /^galaxy-v\d+-(snap_\w+)\.(?:bin\.gz|ids\.json)$/.exec(f)?.[1]
    if (/^terrain-v\d+-[0-9a-f]+\.bin$/.test(f) || (id && !published.has(id))) drop(path.join(dir, f))
  }
  for (const sub of ['verified', 'whole']) {
    const checked = path.join(dir, sub)
    if (fs.existsSync(checked)) for (const f of fs.readdirSync(checked)) if (!published.has(f)) drop(path.join(checked, f))
  }
  const side = path.join(dir, 'patch')
  if (fs.existsSync(side)) for (const f of fs.readdirSync(side)) if (!published.has(/^(snap_\w+)\.json$/.exec(f)?.[1] ?? '')) drop(path.join(side, f))
  return n
}

const verified = new Set<string>()
const keptWholeMarker = (dataDir: string, id: string) => path.join(dataDir, 'cache', 'whole', id)

/**
 * A sealed file is read only and never rewritten, so a digest checked once holds while the file is the same one: same size, modification time and inode.
 * The check is recorded beside the cache, and a later process skips hashing a file of several gigabytes that has not changed (#705). A file that changed
 * is hashed in full, as before. The record is written only after a full hash, or by the seal that computed the digest, and a failure to write it costs only time.
 */
const verifiedMarker = (dataDir: string, id: string) => path.join(dataDir, 'cache', 'verified', id)
const fileStamp = (file: string): string => { const st = fs.statSync(file); return `${st.size}:${st.mtimeMs}:${st.ino}` }
function markVerified(dataDir: string, id: string, digest: string, file: string): void {
  try {
    const marker = verifiedMarker(dataDir, id)
    fs.mkdirSync(path.dirname(marker), { recursive: true })
    fs.writeFileSync(`${marker}.tmp${process.pid}`, `${digest}\n${fileStamp(file)}\n`)
    fs.renameSync(`${marker}.tmp${process.pid}`, marker)
  } catch { /* the next process hashes the file */ }
}
function recordedVerified(dataDir: string, id: string, digest: string | null | undefined, file: string): boolean {
  try { return !!digest && fs.readFileSync(verifiedMarker(dataDir, id), 'utf8') === `${digest}\n${fileStamp(file)}\n` } catch { return false }
}

function verifyDigest(catalog: Catalog, id: string, digest: string | null | undefined): void {
  if (verified.has(id)) return
  const file = sealedPath(catalog.dataDir, id)
  if (!recordedVerified(catalog.dataDir, id, digest, file)) {
    if (sha256File(file) !== digest) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `snapshot ${id} does not match its recorded digest`, { detail: 'digest_mismatch' })
    markVerified(catalog.dataDir, id, digest!, file)
  }
  verified.add(id)
}

/** The file to read a published snapshot from: its sealed file, or one rebuilt from its delta (checked against the digest of the sealed file it starts from). */
export function snapshotFile(catalog: Catalog, snapshot: SnapshotRow): string {
  const file = sealedPath(catalog.dataDir, snapshot.id)
  if (fs.existsSync(file)) { verifyDigest(catalog, snapshot.id, snapshot.store_digest); return file }
  const built = materialise(catalog.dataDir, snapshot.id, (base) => verifyDigest(catalog, base, catalog.snapshot(base)?.store_digest))
  if (!built) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `snapshot ${snapshot.id} is missing from the data directory`, { detail: 'missing' })
  return built
}

/** Open a published snapshot read only; the digest is verified the first time this process opens it. */
export function openSnapshot(catalog: Catalog, snapshot: SnapshotRow): Database.Database {
  if (snapshot.state !== 'published' || !snapshot.store_digest) {
    throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `snapshot ${snapshot.id} is not published`, { detail: 'not_published' })
  }
  const db = new Database(snapshotFile(catalog, snapshot), { readonly: true, fileMustExist: true })
  db.pragma('query_only = ON')
  return db
}

/** One `meta` value of a published snapshot, without rebuilding one kept as a delta. */
export function metaValue(catalog: Catalog, snapshot: SnapshotRow, key: string): string | undefined {
  const delta = readDelta(catalog.dataDir, snapshot.id)
  if (delta && !fs.existsSync(sealedPath(catalog.dataDir, snapshot.id))) return delta.meta.find(([k]) => k === key)?.[1]
  const db = openSnapshot(catalog, snapshot)
  try { return (db.prepare('select value from meta where key = ?').get(key) as { value: string } | undefined)?.value } finally { db.close() }
}

/** Every regular table as JSON lines, tables by name and rows by primary key, without `meta`, in chunks of about 64 KiB so memory does not grow with the snapshot. */
export function* normalizedDumpChunks(db: Database.Database): Generator<string> {
  const tables = (db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like 'symbol_fts%' and name <> 'meta' order by name").all() as Array<{ name: string }>).map((t) => t.name)
  let chunk = ''
  let wrote = false
  const rows = function* (): Generator<string> {
    for (const table of tables) {
      const cols = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string; pk: number }>
      const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)
      const order = (pk.length ? pk : cols.map((c) => c.name)).map((c) => `"${c}"`).join(', ')
      for (const row of db.prepare(`select * from "${table}" order by ${order}`).iterate()) yield JSON.stringify({ table, row })
    }
    for (const row of db.prepare('select symbol_id, name, qualified_name from symbol_fts order by symbol_id').iterate()) yield JSON.stringify({ table: 'symbol_fts', row })
  }
  for (const line of rows()) {
    wrote = true
    chunk += line + '\n'
    if (chunk.length >= 65536) { yield chunk; chunk = '' }
  }
  if (!wrote) yield '\n'
  else if (chunk) yield chunk
}

/** The whole dump as one string; only for small snapshots (a very large one overflows the string limit, so stream `normalizedDumpChunks`). */
export function normalizedDump(db: Database.Database): string {
  return [...normalizedDumpChunks(db)].join('')
}
