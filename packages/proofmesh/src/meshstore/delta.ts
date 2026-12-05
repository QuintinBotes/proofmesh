// Snapshot deltas (FR2700 to FR2704, #31): ids derive from content, so two snapshots of one repository share almost every row. Only the newest
// snapshot of a repository stays a whole sealed file; each older one is kept as the rows that differ from the snapshot it was compacted onto
// (a reverse delta), and is rebuilt into a private temporary file when something opens it. The data directory grows by what an edit changed.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'

/**
 * A copy of a sealed file, cloned where the file system can (#625). libuv copies byte by byte on macOS even when asked to clone, about a second
 * for a 100 MB snapshot on a busy machine, so there `cp -c` asks for clonefile(2); a copy that fails is made the plain way.
 */
export function cloneFile(from: string, to: string): void {
  if (process.platform === 'darwin') {
    try { execFileSync('/bin/cp', ['-c', from, to], { stdio: 'ignore' }); return } catch { fs.rmSync(to, { force: true }) }
  }
  fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE)
}

/** Above this a sealed file is not read through: reading gigabytes would cost more than the pages a one-file patch touches (#625). */
export const READ_THROUGH_MAX_BYTES = 512 * 1024 * 1024

/**
 * Reads a file once, in order, so its pages are in memory. A clone shares the sealed file's blocks but none of its cached pages, and a sealed
 * file read only in part since it was written is much the same: one sequential read (about 22 ms for 100 MB) spares a patch a random read
 * from disk for every page its whole-table scans touch, which was most of a one-edit index (#625). A file over `max` is left alone: there the
 * patch reads only the pages it touches, as before.
 */
export function readThrough(file: string, max = READ_THROUGH_MAX_BYTES): void {
  const fd = fs.openSync(file, 'r'), chunk = Buffer.allocUnsafe(1 << 20)
  try {
    if (fs.fstatSync(fd).size > max) return
    while (fs.readSync(fd, chunk) > 0) { /* into the page cache */ }
  } finally { fs.closeSync(fd) }
}

export const deltaPath = (dataDir: string, snapshotId: string) => path.join(dataDir, 'snapshots', `${snapshotId}.delta`)
const sealed = (dataDir: string, snapshotId: string) => path.join(dataDir, 'snapshots', `${snapshotId}.db`)

type Row = unknown[]
/** `del` holds the primary keys the base has and this snapshot lacks; `put` the whole rows of this snapshot that the base lacks or has differently. */
export type TableDelta = { del: Row[]; put: Row[] }
/** `pk` names where each table's primary key columns sit in a `put` row, so a delta can be composed with another without its schema. */
export type Delta = { v: 1; id: string; base: string; meta: Array<[string, string]>; pk: Record<string, number[]>; tables: Record<string, TableDelta> }

type TableInfo = { name: string; cols: string[]; pk: string[] }
const quote = (s: string) => `"${s}"`

/** Every regular table the delta carries: all but `meta` (carried whole) and the full-text index (rebuilt from `symbol`). */
function tablesOf(db: Database.Database, schema: string): TableInfo[] {
  const names = (db.prepare(`select name from ${schema}.sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like 'symbol_fts%' and name <> 'meta' order by name`).all() as Array<{ name: string }>).map((t) => t.name)
  return names.map((name) => {
    const cols = db.prepare(`pragma ${schema}.table_info(${quote(name)})`).all() as Array<{ name: string; pk: number }>
    return { name, cols: cols.map((c) => c.name), pk: cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name) }
  })
}

/** Per table, a JSON array of the primary keys written since a head was copied from its base; a table not listed is diffed whole. */
export type ChangedKeys = Record<string, string>

/**
 * Patching (#31): logs the primary key of every row a write on this connection inserts, updates or deletes, so the copy's reverse delta
 * reads those rows only. Temporary triggers live in this connection, never in the file. Recursive triggers make the rows a REPLACE removes
 * fire the delete trigger too; a table with a key column other than TEXT or INTEGER is not logged, and so is diffed whole.
 */
export function trackChanges(db: Database.Database): void {
  db.pragma('recursive_triggers = ON')
  // No key on the log: a statement's own conflict clause overrides a trigger's, so an `or ignore` here would not ignore.
  db.exec('create temp table changed_key (tbl text not null, k text not null)')
  for (const t of tablesOf(db, 'main')) {
    const types = db.prepare(`pragma main.table_info(${quote(t.name)})`).all() as Array<{ name: string; type: string; pk: number }>
    if (!t.pk.length || types.some((c) => c.pk > 0 && !/^(TEXT|INTEGER)$/i.test(c.type))) continue
    const log = (row: string) => `insert into changed_key values ('${t.name}', json_array(${t.pk.map((c) => `${row}.${quote(c)}`).join(', ')}));`
    for (const [event, rows] of [['insert', ['new']], ['update', ['old', 'new']], ['delete', ['old']]] as const) {
      db.exec(`create temp trigger ${quote(`changed_${event}_${t.name}`)} after ${event} on main.${quote(t.name)} begin ${rows.map(log).join(' ')} end`)
    }
  }
}

/** The keys `trackChanges` logged, for each table it logs. */
export function changedKeys(db: Database.Database): ChangedKeys {
  const tracked = db.prepare("select substr(name, 16) from temp.sqlite_master where type = 'trigger' and name like 'changed\\_insert\\_%' escape '\\'").pluck().all() as string[]
  const keys = new Map(db.prepare('select tbl, json_group_array(json(k)) from (select distinct tbl, k from changed_key) group by tbl').raw().all() as Array<[string, string]>)
  return Object.fromEntries(tracked.map((t) => [t, keys.get(t) ?? '[]']))
}

export function readDelta(dataDir: string, snapshotId: string): Delta | undefined {
  const file = deltaPath(dataDir, snapshotId)
  return fs.existsSync(file) ? (JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')) as Delta) : undefined
}

function writeDelta(dataDir: string, delta: Delta): void {
  const file = deltaPath(dataDir, delta.id), tmp = `${file}.tmp${process.pid}`
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(delta), { level: 6 }), { mode: 0o444 })
  fs.renameSync(tmp, file)
}

/**
 * The rows that rebuild `baseFile` from `headFile`, or undefined when that is not worth it: the tables differ, a table has no primary key,
 * or the rows that differ outweigh a quarter of the file (a snapshot of another repository, or one built under a different format).
 */
export function diffFiles(baseId: string, headId: string, baseFile: string, headFile: string, only?: ChangedKeys): Delta | undefined {
  const db = new Database(headFile, { readonly: true, fileMustExist: true })
  db.pragma('mmap_size = 536870912')
  try {
    db.exec(`attach database '${baseFile.replace(/'/g, "''")}' as p`)
    const mine = tablesOf(db, 'main'), theirs = tablesOf(db, 'p')
    if (JSON.stringify(mine) !== JSON.stringify(theirs) || mine.some((t) => !t.pk.length)) return undefined
    const budget = fs.statSync(baseFile).size / 4
    let bytes = 0
    const tables: Delta['tables'] = {}, pks: Delta['pk'] = {}
    for (const t of mine) {
      pks[t.name] = t.pk.map((c) => t.cols.indexOf(c))
      const pk = t.pk.map(quote).join(', ')
      // A table whose changed keys are known differs at most in those rows: every other key was never written since the head was copied from the base.
      const keys = only?.[t.name]
      if (keys === '[]') continue
      const where = keys === undefined ? '' : ` where (${pk}) in (select ${t.pk.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')} from json_each(?))`
      const args = keys === undefined ? [] : [keys]
      const del = db.prepare(`select ${pk} from main.${quote(t.name)}${where} except select ${pk} from p.${quote(t.name)}${where}`).raw().all(...args, ...args) as Row[]
      const put = db.prepare(`select * from p.${quote(t.name)}${where} except select * from main.${quote(t.name)}${where}`).raw().all(...args, ...args) as Row[]
      bytes += JSON.stringify(del).length + JSON.stringify(put).length
      if (bytes > budget) return undefined
      if (del.length || put.length) tables[t.name] = { del, put }
    }
    const meta = db.prepare('select key, value from p.meta order by key').raw().all() as Array<[string, string]>
    return { v: 1, id: baseId, base: headId, meta, pk: pks, tables }
  } finally {
    db.close()
  }
}

/** The diff of `baseId` against the head file, which is at the first of `headFiles` that exists (staging before the seal renames it, the sealed path after). */
function diffAny(baseId: string, headId: string, baseFile: string, headFiles: string[], only?: ChangedKeys): Delta | undefined {
  for (const head of headFiles) {
    try { if (fs.existsSync(head)) return diffFiles(baseId, headId, baseFile, head, only) } catch { /* renamed under us: the next path */ }
  }
  return undefined
}

const WORKER = fileURLToPath(new URL('./delta-worker.mjs', import.meta.url))

/**
 * Starts the diff of `baseId`'s sealed file against the head, on another thread when the bundle has the worker, so it runs while the seal
 * hashes and syncs the head (the diff costs a quarter of a second, and an edit's whole rebuild is about five). Resolves to undefined when no delta is worth keeping.
 */
export function startCompaction(dataDir: string, baseId: string, headId: string, headFiles: string[], only?: ChangedKeys): Promise<Delta | undefined> {
  const baseFile = sealed(dataDir, baseId)
  if (baseId === headId || !fs.existsSync(baseFile)) return Promise.resolve(undefined)
  if (!fs.existsSync(WORKER)) return new Promise((resolve) => setImmediate(() => { try { resolve(diffAny(baseId, headId, baseFile, headFiles, only)) } catch { resolve(undefined) } }))
  return new Promise((resolve) => {
    const w = new Worker(WORKER, { workerData: { baseId, headId, baseFile, headFiles, only } })
    w.once('message', (d: Delta | null) => resolve(d ?? undefined))
    w.once('error', () => resolve(undefined))
    w.once('exit', () => resolve(undefined))
  })
}

/** Replaces the sealed file of `baseId` by its delta, once the head it was diffed against is sealed. Whether the delta rebuilds it is checked by the tests, not here. */
export function finishCompaction(dataDir: string, delta: Delta | undefined): boolean {
  if (!delta || !fs.existsSync(sealed(dataDir, delta.base))) return false
  writeDelta(dataDir, delta)
  fs.rmSync(sealed(dataDir, delta.id), { force: true })
  return true
}

/** `inner` rebuilds a snapshot from `outer.id`, and `outer` rebuilds that one from its base: the delta that rebuilds the snapshot from the base directly. */
export function compose(inner: Delta, outer: Delta): Delta {
  const tables: Delta['tables'] = {}
  // A row `inner` leaves alone is the same in `outer.id` and in the snapshot `inner` describes, so `outer`'s change to it stands; every other row is `inner`'s.
  for (const name of new Set([...Object.keys(inner.tables), ...Object.keys(outer.tables)])) {
    const pk = outer.pk[name] ?? inner.pk[name]!
    const key = (r: Row) => JSON.stringify(pk.map((i) => r[i]))
    const mine = inner.tables[name] ?? { del: [], put: [] }, theirs = outer.tables[name] ?? { del: [], put: [] }
    const touched = new Set([...mine.del.map((k) => JSON.stringify(k)), ...mine.put.map(key)])
    tables[name] = { del: [...mine.del, ...theirs.del.filter((k) => !touched.has(JSON.stringify(k)))], put: [...mine.put, ...theirs.put.filter((r) => !touched.has(key(r)))] }
  }
  return { v: 1, id: inner.id, base: outer.base, meta: inner.meta, pk: { ...outer.pk, ...inner.pk }, tables }
}

const dependents = (dataDir: string, snapshotId: string): Delta[] =>
  fs.readdirSync(path.join(dataDir, 'snapshots')).flatMap((f) => {
    const id = /^(.+)\.delta$/.exec(f)?.[1], d = id && id !== snapshotId ? readDelta(dataDir, id) : undefined
    return d?.base === snapshotId ? [d] : []
  })

/** Whether another delta rebuilds from this snapshot, so removing its whole file would strand it. */
export const hasDependents = (dataDir: string, snapshotId: string): boolean => dependents(dataDir, snapshotId).length > 0

/** Retires a snapshot kept as a delta: each delta that rebuilds from it is composed with its own, so it rebuilds from the retired one's base. */
export function retireDelta(dataDir: string, snapshotId: string): void {
  const delta = readDelta(dataDir, snapshotId)
  if (!delta) return
  for (const d of dependents(dataDir, snapshotId)) writeDelta(dataDir, compose(d, delta))
  fs.rmSync(deltaPath(dataDir, snapshotId), { force: true })
}

const sweepStale = (root: string) => {
  if (!fs.existsSync(root)) return
  for (const d of fs.readdirSync(root)) {
    const pid = Number(d)
    let alive = pid === process.pid
    if (!alive) try { process.kill(pid, 0); alive = true } catch { alive = false }
    if (!alive) fs.rmSync(path.join(root, d), { recursive: true, force: true })
  }
}

const made = new Map<string, string>()
let exitHook = false

/**
 * A whole file for a snapshot kept as a delta: the sealed file at the end of its chain, copied and patched with each delta in turn. The copy
 * lives in `cache/materialised/<pid>/` until this process ends (or a later process finds the pid gone), so reading a snapshot twice builds it once.
 */
/**
 * The one delta that rebuilds `snapshotId` from the whole sealed file its chain of deltas ends at, the chain composed (as `retireDelta` composes):
 * applied once, it costs one pass however many edits the chain has grown by, where applying each delta cost a pass of its own, seconds for a
 * snapshot a revert made current again after many edits (#625). Undefined when the snapshot is not kept as a delta.
 */
export function chainDelta(dataDir: string, snapshotId: string): Delta | undefined {
  const chain: Delta[] = []
  for (let at = snapshotId, d = readDelta(dataDir, at); d; at = d.base, d = readDelta(dataDir, at)) {
    chain.push(d)
    if (chain.length > 10_000) throw new Error(`snapshot deltas of ${snapshotId} loop`)
  }
  return chain.length ? chain.reduce((inner, outer) => compose(inner, outer)) : undefined
}

export function materialise(dataDir: string, snapshotId: string, verifyBase: (id: string) => void): string | undefined {
  const known = made.get(`${dataDir}\n${snapshotId}`)
  if (known && fs.existsSync(known)) return known
  const whole = chainDelta(dataDir, snapshotId)
  if (!whole) return undefined
  const at = whole.base
  if (!fs.existsSync(sealed(dataDir, at))) return undefined
  verifyBase(at)
  const root = path.join(dataDir, 'cache', 'materialised')
  sweepStale(root)
  const dir = path.join(root, String(process.pid))
  fs.mkdirSync(dir, { recursive: true })
  if (!exitHook) { exitHook = true; process.on('exit', () => { try { fs.rmSync(path.join(root, String(process.pid)), { recursive: true, force: true }) } catch { /* the next process sweeps it */ } }) }
  const file = path.join(dir, `${snapshotId}.db`), tmp = `${file}.tmp`
  cloneFile(sealed(dataDir, at), tmp)
  // The clone has none of the sealed file's cached pages, and applying the deltas reads them at random (#625).
  readThrough(tmp)
  fs.chmodSync(tmp, 0o600)
  const db = new Database(tmp)
  try {
    db.pragma('foreign_keys = OFF')
    db.pragma('journal_mode = OFF')
    db.transaction(() => apply(db, whole))()
  } finally {
    db.close()
  }
  fs.chmodSync(tmp, 0o444)
  fs.renameSync(tmp, file)
  made.set(`${dataDir}\n${snapshotId}`, file)
  return file
}

function apply(db: Database.Database, d: Delta): void {
  const live = tablesOf(db, 'main')
  for (const t of live) {
    const change = d.tables[t.name]
    if (!change) continue
    const where = t.pk.map((c) => `${quote(c)} = ?`).join(' and ')
    const remove = db.prepare(`delete from ${quote(t.name)} where ${where}`)
    for (const key of change.del) remove.run(...key)
    const put = db.prepare(`insert or replace into ${quote(t.name)} (${t.cols.map(quote).join(', ')}) values (${t.cols.map(() => '?').join(', ')})`)
    for (const row of change.put) put.run(...row)
  }
  // The full-text index holds one row per symbol, so it follows the symbol rows: drop every symbol the delta removes or replaces, add each it puts.
  const symbol = d.tables.symbol
  if (symbol) {
    const cols = live.find((t) => t.name === 'symbol')!.cols, at = (c: string) => cols.indexOf(c)
    const gone = [...symbol.del.map((k) => k[0]), ...symbol.put.map((r) => r[at('id')])]
    db.prepare('delete from symbol_fts where symbol_id in (select value from json_each(?))').run(JSON.stringify(gone))
    const add = db.prepare('insert into symbol_fts (symbol_id, name, qualified_name) values (?, ?, ?)')
    for (const r of symbol.put) add.run(r[at('id')], r[at('name')], r[at('qualified_name')])
  }
  db.exec('delete from meta')
  const meta = db.prepare('insert into meta (key, value) values (?, ?)')
  for (const [k, v] of d.meta) meta.run(k, v)
}
