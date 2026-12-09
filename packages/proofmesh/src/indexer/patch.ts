// Patching the newest snapshot (#31, #511, #513): an incremental index copies the repository's newest sealed snapshot
// and rewrites only the rows those files reach, instead of writing every fact again. Each rule here says when that seals the rows a
// clean index would; anything else, or a rule found broken once the files are analysed, builds the snapshot whole.
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import type { CyclePair } from './module-cycles.js'
import type { UnresolvedRow } from '../query/summary.js'
import { canonicalJson, derivedId } from '../core/hash.js'
import type { DocRef } from './doc-comments.js'

/** A patch found unsound after analysis: the index starts again and builds whole. */
export class NotPatchable extends Error {
  /** The files the attempt replayed and analysed. */
  reuse?: { reused: number; analysed: number }
}

/** What a patch needs of a snapshot that the snapshot does not hold, kept beside it in the cache and never part of it. */
export type PatchSide = { v: 1; snapshot: string; workspace: Record<string, string>; doc_refs: Record<string, DocRef[]>; relationships?: Record<string, string>; /** Each workspace digest without its relationships (#740). */ shapes?: Record<string, string>; /** And without its `contains` relationships (#860). */ uncontained?: Record<string, string>; /** And without its ORM sites, which are kept by file (#955). */ core?: Record<string, string>; sites?: Record<string, Record<string, string>>; /** The module pairs the syntax tier binds, which module cycles are found in (#625). */ cycle_pairs?: CyclePair[]; /** The unresolved assertions counted as the summary counts them (#625). */ unresolved?: UnresolvedRow[] }
const sideFile = (dataDir: string, id: string) => path.join(dataDir, 'cache', 'patch', `${id}.json`)

export function readSide(dataDir: string, id: string): PatchSide | undefined {
  try {
    const side = JSON.parse(fs.readFileSync(sideFile(dataDir, id), 'utf8')) as PatchSide
    return side.v === 1 && side.snapshot === id ? side : undefined
  } catch {
    return undefined
  }
}

/** Written once a snapshot is published. A revert makes an older snapshot current again, so each is kept while its snapshot is. */
export function writeSide(dataDir: string, side: PatchSide): void {
  const file = sideFile(dataDir, side.snapshot), tmp = `${file}.tmp${process.pid}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(side))
  fs.renameSync(tmp, file)
  const snapshots = path.join(dataDir, 'snapshots')
  for (const f of fs.readdirSync(path.dirname(file))) {
    const id = /^(snap_\w+)\.json$/.exec(f)?.[1]
    if (id && !fs.existsSync(path.join(snapshots, `${id}.db`)) && !fs.existsSync(path.join(snapshots, `${id}.delta`))) fs.rmSync(path.join(path.dirname(file), f), { force: true })
  }
}

/** The adapters a patch rewrites by symbol reachability, which holds because constrained resolution does not read their facts (Python only with Pyright on). */
const PATCHING = new Set(['typescript', 'python', 'csharp'])
/** The syntax-tier sources a patch rewrites file by file (#511, #625): their relationships are digested by site and a clean index leaves free rowids after their symbols. */
export const BY_SITE = /\.(go|java|kt|php|rb)$/
export const bySite = (adapter: string, file: string): boolean => adapter === 'syntax' && BY_SITE.test(file)

/**
 * The files to re-analyse and rewrite when the snapshot `prev` can be patched into this index's, or why it cannot. It can when its
 * identity differs only in the manifest, the files it shares with this index are in the same order, and only by-site syntax (Go, Java, Kotlin, PHP, Ruby), C#, Python or TypeScript sources changed or need
 * analysing again: a file whose content or cache key differs from the one `prev` replayed, or whose facts are no longer cached. A file
 * added or removed (#740, #860) is a source the patching adapter analyses or analysed: `added` and `removed` name them, and a
 * removed one is in `files` as a re-analysed file that declares nothing.
 * `same` holds, for each of those files whose content `prev` holds, the facts object it replayed: a file whose new facts are that
 * object again is written as `prev` holds it, as if replayed, however many files are analysed again.
 */
/**
 * A patch that analyses again more than this share of its adapter's files, and at least this many, is built whole instead (#1253). Measured
 * on 3,000-file C# and TypeScript synthetics once a patch left the relationships it did not change: a patch of body edits is faster up to
 * 10% to 20% of the files. One that adds a symbol to each file it edits moved every symbol row behind it and was faster only up to about 5%;
 * since it moves only its own file's rows, into the free rowids a clean index leaves after each file's symbols (#1278), it is faster up to 10% too.
 */
const PATCH_MAX_SHARE = 0.1, PATCH_MIN_FILES = 100

export function planPatch(prev: Database.Database, a: {
  identity: Record<string, unknown>
  paths: string[]
  hashes: Map<string, string>
  docs: Record<string, string>
  envFiles: Record<string, string>
  runs: Array<{ id: string; sources: string[]; keys: Map<string, string>; alone?: (path: string) => string; rekey?: (hashes: Map<string, string>) => Map<string, string>; units?: Array<{ id: string; files: string[]; depends_on?: string[] }>; /** Constrained resolution reads its facts (Python with Pyright off), so it is never patched. */ constrained?: boolean }>
  cached: (key: string) => boolean
  hasGoDigests?: boolean
}): { adapter: string; files: Set<string>; meta: Map<string, string>; same: Map<string, string>; go: boolean; shared: Set<string>; fellBack: Set<string>; added: string[]; removed: string[] } | string {
  const meta = new Map(prev.prepare('select key, value from meta').raw().all() as Array<[string, string]>)
  const bare = (identity: Record<string, unknown>) => canonicalJson({ ...identity, manifest_hash: null })
  const was = JSON.parse(meta.get('identity') ?? '{}') as Record<string, unknown>
  if (bare(was) !== bare(a.identity)) {
    // Says what differs: the keys, and for adapters the ones whose manifest or entry changed. Never a value.
    const named = (v: unknown) => new Map(((Array.isArray(v) ? v : []) as Array<{ id?: string }>).map((x) => [x.id ?? '', canonicalJson(x)]))
    const differs = Object.keys({ ...was, ...a.identity }).filter((k) => k !== 'manifest_hash' && canonicalJson(was[k] ?? null) !== canonicalJson(a.identity[k] ?? null)).map((k) => {
      if (k !== 'adapters') return k
      const [x, y] = [named(was[k]), named(a.identity[k])]
      return `adapters (${[...new Set([...x.keys(), ...y.keys()])].filter((id) => x.get(id) !== y.get(id)).join(', ')})`
    })
    return `its identity differs in ${differs.join(', ') || 'its shape'}`
  }
  // The tables a patch writes are the ones its copy was sealed with.
  if (meta.has('format_version') && meta.get('format_version') !== a.identity.format_version) return 'its format version differs'
  for (const key of ['partial', 'body_hash_missing']) if (meta.has(key)) return `it records ${key}`
  // A fallback decided by the file's inputs is recorded with its key (#841). One the adapter's death or budget caused, or an adapter that was not there, is not, so the snapshot is not patched.
  const fell = JSON.parse(meta.get('fallback_facts') ?? '[]') as Array<{ adapter: string; path: string; input: string; alone?: string }>
  const fallbacks = meta.has('fallbacks') ? (JSON.parse(meta.get('fallbacks')!) as { handoffs: Array<{ files: number; kind: string }> }).handoffs : []
  if (fallbacks.some((h) => h.kind !== 'failed') || fallbacks.reduce((n, h) => n + h.files, 0) !== fell.length) return 'it records fallbacks'
  const fellWith = new Map(fell.map((r) => [`${r.adapter}\n${r.path}`, r]))
  const fellBack = new Set<string>()
  const rows = prev.prepare('select path, content_hash, capabilities from file order by rowid').all() as Array<{ path: string; content_hash: string | null; capabilities: string }>
  const [had, has] = [new Set(rows.map((r) => r.path)), new Set(a.paths)]
  const added = a.paths.filter((x) => !had.has(x)), gone = rows.filter((r) => !has.has(r.path))
  const kept = a.paths.filter((x) => had.has(x))
  if (rows.filter((r) => has.has(r.path)).some((r, i) => r.path !== kept[i])) return 'the files differ: in another order'
  // A removed file the patching adapter analysed is patched out as a re-analysed file that declares nothing (#740).
  const removed = new Set<string>(), goRemoved = new Set<string>()
  // The patching adapter is the one that analysed the removed files, and the one that analyses the re-analysed files.
  let adapter: string | undefined
  const constrained = new Set(a.runs.filter((r) => r.constrained).map((r) => r.id))
  for (const r of gone) {
    const tier = r.content_hash === null ? undefined : (JSON.parse(r.capabilities) as { tier?: string }).tier
    const by = tier?.startsWith('precise:') ? tier.slice('precise:'.length) : undefined
    if (by && PATCHING.has(by) && !constrained.has(by) && (adapter ?? by) === by) { removed.add(r.path); adapter = by }
    else if (tier === 'syntax' && a.hasGoDigests && BY_SITE.test(r.path)) goRemoved.add(r.path)
    else return `the files differ: ${added.length} added${added[0] ? ` (${added[0]})` : ''}, ${gone.length} removed (${r.path})`
  }
  if (canonicalJson((JSON.parse(meta.get('doc_links') ?? '{}') as { docs?: unknown }).docs ?? {}) !== canonicalJson(a.docs)) return 'a doc changed'
  if (canonicalJson((JSON.parse(meta.get('env_vars') ?? '{}') as { files?: unknown }).files ?? {}) !== canonicalJson(a.envFiles)) return 'an environment file changed'
  const replay = JSON.parse(meta.get('replay_facts') ?? '[]') as Array<{ adapter: string; path: string; input: string; object: string }>
  const replayed = new Map(replay.map((r) => [`${r.adapter}\n${r.path}`, r.input]))
  const content = new Map(rows.flatMap((r) => r.content_hash === null ? [] : [[r.path, r.content_hash]]))
  // A file that failed by its content has no facts to replay, but its failure is the same while its key is (adapter '' keys a file that is not UTF-8 by its bytes).
  const failedWith = new Map((JSON.parse(meta.get('failed_facts') ?? '[]') as Array<{ adapter: string; path: string; input: string }>).map((r) => [`${r.adapter}\n${r.path}`, r.input]))
  const stillFailed = new Set<string>()
  const files = new Set<string>(), goFiles = new Set<string>()
  for (const run of a.runs) {
    let priorKeys: Map<string, string> | undefined
    for (const p of run.sources) {
      const key = run.keys.get(p)!
      const prior = replayed.get(`${run.id}\n${p}`)
      if (prior === key && a.cached(key)) continue
      if (fellWith.has(`${run.id}\n${p}`)) {
        // The file falls back again: the syntax tier's rows it was sealed with are the ones a clean index writes.
        const was = fellWith.get(`${run.id}\n${p}`)!
        if (was.input !== key && (was.alone === undefined || was.alone !== run.alone?.(p))) return `${p} fell back and its inputs changed`
        fellBack.add(p)
        continue
      }
      if (failedWith.get(`${run.id}\n${p}`) === key && a.cached(key)) { stillFailed.add(p); continue }
      if (a.hasGoDigests && bySite(run.id, p)) { goFiles.add(p); continue }
      if (adapter && adapter !== run.id) return `${run.id} analyses ${p} again`
      if (!PATCHING.has(run.id) || run.constrained || (run.id === 'csharp' && !run.rekey)) return `${run.id} analyses ${p} again`
      // For C#, an edit patches when it changes only the file's own evidence, every compilation input staying the same; an added or removed file re-analyses the files its key rule names (#860).
      // An edited file is analysed again whatever its own units say (#1241). A file an edit re-keys through another unit (one of its own, keyed
      // by the declarations it binds by name) is analysed again too (#1261); one whose project's unit holds an edited file is refused, as every file of it is re-keyed.
      if (run.id === 'csharp' && !added.length && !gone.length) {
        priorKeys ??= run.rekey!(content)
        if (prior === undefined || prior === key) return `csharp facts are missing for ${p}`
        const input = prior !== priorKeys.get(p) && content.get(p) === a.hashes.get(p) ? changedInput(run.units ?? [], p, (f) => content.get(f) !== a.hashes.get(f)) : undefined
        if (input) return `csharp compilation inputs changed for ${p}: ${input}`
      }
      adapter = run.id
      files.add(p)
    }
  }
  for (const r of rows) {
    if (!has.has(r.path)) continue
    const now = a.hashes.get(r.path)
    if (now === undefined && r.content_hash !== null) return `${r.path} is no longer captured`
    if (now !== undefined && r.content_hash === null) {
      if (now === failedWith.get(`\n${r.path}`) || (stillFailed.has(r.path) && !files.has(r.path) && !goFiles.has(r.path))) continue
      return `${r.path} was not indexed`
    }
    if (now !== undefined && now !== r.content_hash && !files.has(r.path) && !goFiles.has(r.path)) return `${r.path} changed`
  }
  for (const p of added) if (!files.has(p) && !goFiles.has(p)) return `the files differ: ${p} is added and no patching adapter analyses it`
  for (const p of removed) files.add(p)
  for (const p of goRemoved) goFiles.add(p)
  if (goFiles.size && files.size) return 'the syntax tier and another adapter both analyse files again'
  if (!files.size && !goFiles.size) return 'no file is analysed again'
  // A patch rewrites each changed row with every index and the change log in place, about ten times what a whole build pays for one; past a
  // share of the patching adapter's files a whole build, which reads every other file's facts from the cache, writes sooner (#1253).
  const again = goFiles.size || files.size, of = a.runs.find((r) => r.id === (goFiles.size ? 'syntax' : adapter))?.sources.length ?? a.paths.length
  if (again >= (Number(process.env.PROOFMESH_TEST_PATCH_MIN_FILES) || PATCH_MIN_FILES) && again > of * PATCH_MAX_SHARE) return `${again} of ${of} files are analysed again, more than the ${PATCH_MAX_SHARE * 100}% a patch writes faster than a whole build`
  const same = new Map(replay.filter((r) => r.adapter === adapter && files.has(r.path) && content.get(r.path) === a.hashes.get(r.path)).map((r) => [r.path, r.object]))
  // Evidence IDs are content-derived. When two paths share bytes, a whole write decides
  // which path owns their common evidence by write order.
  const shared = new Set<string>()
  if (goFiles.size || adapter === 'csharp' || added.length || gone.length) {
    for (const hashes of [content, a.hashes]) {
      const first = new Map<string, string>()
      for (const [file, hash] of hashes) {
        if (!hash) continue
        const other = first.get(hash)
        if (other !== undefined) { shared.add(other); shared.add(file) }
        else first.set(hash, file)
      }
    }
  }
  return { adapter: adapter ?? 'syntax', files: goFiles.size ? goFiles : files, meta, same, go: goFiles.size > 0, shared, fellBack, added, removed: [...removed, ...goRemoved] }
}

/** Which input of `file`'s units changed: an edited file a unit of it (or a unit that one depends on) holds, else undefined, and the file is analysed again. */
function changedInput(units: Array<{ id: string; files: string[]; depends_on?: string[] }>, file: string, edited: (path: string) => boolean): string | undefined {
  const byId = new Map(units.map((u) => [u.id, u]))
  const seen = new Set<string>(), queue = units.filter((u) => u.files.includes(file))
  for (const u of queue) {
    if (seen.has(u.id)) continue
    seen.add(u.id)
    const f = u.files.find((x) => x !== file && edited(x))
    if (f) return `${f} changed what other files read of it (unit ${u.id})`
    queue.push(...(u.depends_on ?? []).flatMap((d) => byId.get(d) ?? []))
  }
  return undefined
}

/** Rebinding can change an untouched caller even when its new target is outside the edited file. */
export function changedGoSites(before: Record<string, string>, after: Record<string, string>, rewritten = new Set<string>()): Set<string> {
  const files = new Set([...Object.keys(before), ...Object.keys(after)])
  // Keys of relationships outside the syntax tier's by-site files are `\n` and their adapter (a patch record before #740 has one, '').
  for (const key of files) {
    if (key !== '' && !key.startsWith('\n')) continue
    files.delete(key)
    if (before[key] !== after[key] && !rewritten.has(key.slice(1))) throw new NotPatchable('relationships outside the by-site syntax files changed')
  }
  return new Set([...files].filter((file) => before[file] !== after[file]))
}

/**
 * The rows a patch wrote (trackChanges logs their keys), each as the snapshot it copied (`base`) held it and as it is now, or undefined for
 * a table whose rows are not logged. A row the patch inserted has no `was`, one it removed no `now`.
 */
export function changedRows(db: Database.Database, base: Database.Database, table: string): ChangedRows | undefined {
  const memo = settled.get(db)
  if (memo?.has(table)) return memo.get(table)!
  const rows = readChangedRows(db, base, table)
  if (rows && memo?.tables.has(table)) memo.set(table, rows)
  return rows
}

type ChangedRows = Array<{ was?: Record<string, unknown>; now?: Record<string, unknown> }>
const settled = new WeakMap<Database.Database, Map<string, ChangedRows> & { tables: Set<string> }>()
/** Says the patch writes no more rows of these tables: their changed rows are read once and kept for each pass that asks again (#625). */
export function settleRows(db: Database.Database, tables: string[]): void {
  settled.set(db, Object.assign(new Map<string, ChangedRows>(), { tables: new Set(tables) }))
}

function readChangedRows(db: Database.Database, base: Database.Database, table: string): ChangedRows | undefined {
  if (!db.prepare("select 1 from temp.sqlite_master where type = 'trigger' and name = ?").get(`changed_insert_${table}`)) return undefined
  const pk = (db.prepare(`pragma main.table_info("${table}")`).all() as Array<{ name: string; pk: number }>).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c, i) => `t."${c.name}" = json_extract(j.value, '$[${i}]')`).join(' and ')
  const logged = db.prepare('select distinct k from changed_key where tbl = ?').pluck().all(table) as string[], keys = `[${logged.join(',')}]`
  // In one statement each, the keys looked up in the table's key index, not a statement a key (#625): j.key is the key's place in the list.
  const read = (d: Database.Database): Array<Record<string, unknown> | undefined> => {
    const stmt = d.prepare(`select j.key, t.* from json_each(?) j cross join main."${table}" t on ${pk}`).raw()
    const columns = stmt.columns().slice(1).map((c) => c.name), rows: Array<Record<string, unknown> | undefined> = []
    for (const [at, ...values] of stmt.all(keys) as unknown[][]) {
      const row: Record<string, unknown> = {}
      columns.forEach((c, i) => { row[c] = values[i] })
      rows[at as number] = row
    }
    return rows
  }
  const [was, now] = [read(base), read(db)]
  return logged.map((_, i) => ({ was: was[i], now: now[i] }))
}

/**
 * The files whose aggregates (file_stat, file_link) a patch may have changed: those of a symbol whose file or kind it changed, and those at
 * either end of an edge it added, removed or resolved differently, as the base and the patch hold them. Undefined when either table is not logged.
 */
export function aggregateFiles(db: Database.Database, base: Database.Database): string[] | undefined {
  const symbols = changedRows(db, base, 'symbol'), edges = changedRows(db, base, 'edge')
  if (!symbols || !edges) return undefined
  const files = new Set<string>()
  for (const { was, now } of symbols) if (was?.file_id !== now?.file_id || was?.kind !== now?.kind) for (const s of [was, now]) if (s) files.add(s.file_id as string)
  const [fileWas, fileNow] = [base, db].map((d) => d.prepare('select file_id from symbol where id = ?').pluck())
  for (const { was, now } of edges) {
    if (was?.resolution === now?.resolution) continue
    for (const end of [String((was ?? now)!.src), String((was ?? now)!.dst)]) {
      if (end.startsWith('file_')) { files.add(end); continue }
      for (const f of [fileWas!.get(end), fileNow!.get(end)]) if (typeof f === 'string') files.add(f)
    }
  }
  return [...files]
}

const detail = (row: Record<string, unknown>) => (typeof row.detail === 'string' ? JSON.parse(row.detail) as Record<string, unknown> : {})
/** The evidence a symbol row names: its own, its overloads' and its documentation comment's. */
const symbolCites = (s: Record<string, unknown>): unknown[] => { const d = detail(s); return [s.evidence_id, ...(Array.isArray(d.overload_evidence_ids) ? d.overload_evidence_ids : []), (d.doc as { evidence_id?: unknown } | undefined)?.evidence_id] }

/**
 * The evidence a patch may have left uncited: rows it wrote, and rows a row it wrote, replaced or removed cites or cited. In the snapshot it
 * copied every evidence row is cited (a clean index writes none uncited, and each patch drops what it uncited), so a row outside these is
 * still cited by a row the patch left alone. Undefined when a table that cites evidence is not logged.
 */
function orphanable(db: Database.Database, base: Database.Database): string[] | undefined {
  const ids = new Set<string>()
  const from = (table: string, cited: (row: Record<string, unknown>) => unknown[]) => {
    const rows = changedRows(db, base, table)
    if (!rows) return false
    for (const r of rows) {
      // A row written again citing what it cited (a symbol a patch moved) leaves nothing uncited (FR11703).
      const [was, now] = [r.was, r.now].map((row) => row && cited(row))
      if (was && now && JSON.stringify(was) === JSON.stringify(now)) continue
      for (const id of [...was ?? [], ...now ?? []]) if (typeof id === 'string') ids.add(id)
    }
    return true
  }
  const ok = [
    from('evidence', (e) => [e.id]),
    from('symbol', symbolCites),
    from('assertion', (a) => { const d = detail(a); return [d.overload_declaration, d.overload_use] }),
    ...['assertion_evidence', 'navigation_declaration', 'navigation_use', 'local_binding', 'local_use'].map((t) => from(t, (r) => [r.evidence_id])),
  ]
  return ok.every(Boolean) ? [...ids] : undefined
}

/**
 * Removes the evidence rows no row cites any more among those a patch may have left behind: evidence in the re-analysed files and
 * evidence of the passes it wrote whole. A clean index writes no evidence nothing cites. With the snapshot the patch copied (`base`), only
 * the evidence the patch wrote or uncited is looked at, not every row of those files and passes (#625).
 */
export function dropUncited(db: Database.Database, fileIds: string[], producers: string[], base?: Database.Database): void {
  const files = JSON.stringify(fileIds)
  db.exec('create temp table if not exists patch_candidate (id text primary key) without rowid; create temp table if not exists patch_cited (id text primary key) without rowid; delete from patch_candidate; delete from patch_cited')
  const scoped = base && orphanable(db, base)
  // Each id is looked up by its key; the planner otherwise read every row of the files and producers (FR11703).
  if (scoped) db.prepare('insert into patch_candidate select e.id from json_each(?) j cross join evidence e on e.id = j.value where e.file_id in (select value from json_each(?)) or e.extractor in (select value from json_each(?))').run(JSON.stringify(scoped), files, JSON.stringify(producers))
  else db.prepare('insert into patch_candidate select id from evidence where file_id in (select value from json_each(?)) union select e.id from json_each(?) p cross join evidence e on e.extractor = p.value').run(files, JSON.stringify(producers))
  const cite = (sql: string, ...args: unknown[]) => db.prepare(`insert or ignore into patch_cited ${sql}`).run(...args)
  cite('select evidence_id from assertion_evidence where evidence_id in (select id from patch_candidate)')
  // Uses and local bindings cite evidence in their own file.
  for (const table of ['navigation_use', 'local_binding', 'local_use']) cite(`select evidence_id from ${table} where file_id in (select value from json_each(?))`, files)
  // A scoped patch first takes the citations it can find without reading every symbol, assertion or declaration: the assertions' overloads by
  // their indexes, and the symbols and declarations it wrote. Only when a candidate over bytes a file still has is uncited are the others read
  // whole, as a row the patch kept may cite it (FR11703).
  let whole = !scoped
  if (scoped) {
    // `+c.id` has no affinity, as the indexed expression has none, so each candidate is looked up in the overload index.
    for (const key of ['overload_declaration', 'overload_use']) cite(`select distinct c.id from patch_candidate c cross join assertion a on json_extract(a.detail, '$.${key}') = +c.id where a.detail like '%${key}%'`)
    const put = db.prepare('insert or ignore into patch_cited values (?)')
    const symbols = changedRows(db, base!, 'symbol'), declarations = changedRows(db, base!, 'navigation_declaration')
    for (const r of symbols ?? []) if (r.now) for (const id of symbolCites(r.now)) if (typeof id === 'string') put.run(id)
    for (const r of declarations ?? []) if (typeof r.now?.evidence_id === 'string') put.run(r.now.evidence_id)
    // An uncited row over bytes no file has now (the rewritten file's content before the edit) is in no clean index, whoever cites it.
    const current = db.prepare('select 1 from file where content_hash = ? limit 1').pluck()
    // Each candidate is looked up by its key; the planner otherwise read every evidence row (#625).
    whole = !symbols || !declarations || (db.prepare('select distinct e.object_hash from patch_candidate c cross join evidence e on e.id = c.id where c.id not in (select id from patch_cited)').pluck().all() as string[]).some((h) => current.get(h))
  }
  if (whole) {
    cite('select evidence_id from symbol where evidence_id in (select id from patch_candidate)')
    cite("select j.value from symbol s, json_each(s.detail, '$.overload_evidence_ids') j where s.detail like '%overload_evidence_ids%'")
    cite("select json_extract(detail, '$.doc.evidence_id') from symbol where detail like '%\"doc\"%' and json_extract(detail, '$.doc.evidence_id') is not null")
    for (const key of ['overload_declaration', 'overload_use']) cite(`select json_extract(detail, '$.${key}') from assertion where detail like '%${key}%' and json_extract(detail, '$.${key}') is not null`)
    cite('select evidence_id from navigation_declaration where evidence_id in (select id from patch_candidate)')
  }
  db.exec('delete from evidence where id in (select id from patch_candidate) and id not in (select id from patch_cited)')
  // An external symbol can lose its last assertion only where the patch wrote or removed one naming it (FR11703).
  const [assertions, externals] = base && scoped ? ['assertion', 'external_symbol'].map((t) => changedRows(db, base, t)) : []
  if (assertions && externals) {
    const named = new Set<unknown>(externals.flatMap((r) => [r.was?.id, r.now?.id]))
    for (const r of assertions) for (const a of [r.was, r.now]) if (a?.target_kind === 'external') named.add(a.target_id)
    db.prepare("delete from external_symbol where id in (select value from json_each(?)) and not exists (select 1 from assertion where target_id = external_symbol.id and target_kind = 'external')").run(JSON.stringify([...named].filter((x) => typeof x === 'string')))
  } else db.exec("delete from external_symbol where not exists (select 1 from assertion where target_id = external_symbol.id and target_kind = 'external')")
}

/**
 * The snapshot's list of disambiguated stable keys with the re-analysed files' entries replaced by `fresh`, each where a clean index
 * writes it: entries follow the order files are written in (`order`), so a file's go after those of every file written before it.
 */
export function mergeDisambiguated(old: Array<[string, string]>, fresh: Array<[string, string]>, files: Set<string>, order: string[]): Array<[string, string]> {
  const at = new Map<string, number>()
  order.forEach((p, i) => { if (!at.has(p)) at.set(p, i) })
  // A key starts with its file's path and `#`.
  const indexOf = (key: string) => {
    for (let i = key.indexOf('#'); i >= 0; i = key.indexOf('#', i + 1)) { const n = at.get(key.slice(0, i)); if (n !== undefined) return n }
    return -1
  }
  const kept = old.filter(([key]) => ![...files].some((f) => key.startsWith(`${f}#`)))
  const ranked = [...kept, ...fresh].map((e, i) => ({ e, n: indexOf(e[0]), i }))
  if (ranked.slice(0, kept.length).some((r, i, all) => r.n < 0 || (i > 0 && r.n < all[i - 1]!.n))) throw new NotPatchable('the disambiguated keys are not in file order')
  return ranked.sort((a, b) => a.n - b.n || a.i - b.i).map((r) => r.e)
}

/**
 * Paths with the same bytes share their evidence objects (an id is derived from the bytes, the span and the extractor), and the row names one
 * of those paths: the first that writes it. A clean index writes the adapter's evidence in source order and the documentation comments' in path order,
 * so after a patch rewrote some of those paths each shared row is given to the path a clean index would give it to (#842).
 * `members` holds the paths each hash has, `scan` the paths whose rows are looked at; `check` is set once the patch has dropped what nothing cites, when every row must name a path that has its bytes. Returns the rows it gave to another path.
 */
export function reownShared(db: Database.Database, o: { members: Map<string, string[]>; scan: string[]; order: Map<string, number>; producer: string; fileId: (path: string) => string; hashOf: (path: string) => string | undefined; check: boolean }): string[] {
  const pathOf = new Map(o.scan.map((p) => [o.fileId(p), p]))
  const rows = db.prepare('select id, file_id, object_hash, start_byte, end_byte, extractor from evidence where file_id in (select value from json_each(?))').all(JSON.stringify([...pathOf.keys()])) as Array<{ id: string; file_id: string; object_hash: string; start_byte: number; end_byte: number; extractor: string }>
  const set = db.prepare('update evidence set file_id = ? where id = ?')
  const moved: string[] = []
  for (const r of rows) {
    let owner = r.file_id
    const here = o.members.get(r.object_hash) ?? []
    // A span a path cites by its own path (a local binding) is never shared; one nobody else has the bytes of has no other path to go to.
    if (here.some((p) => o.fileId(p) !== owner) && r.id === derivedId('ev', 24, r.object_hash, r.start_byte, r.end_byte, r.extractor)) {
      const first = r.extractor === o.producer ? here.filter((p) => o.order.has(p)).sort((a, b) => o.order.get(a)! - o.order.get(b)!)[0] : r.extractor === 'doc-comments' ? [...here].sort()[0] : undefined
      if (first === undefined) throw new NotPatchable(`evidence of ${r.extractor} is shared between paths`)
      if (o.fileId(first) !== owner) { set.run(owner = o.fileId(first), r.id); moved.push(r.id) }
    }
    if (o.check && o.hashOf(pathOf.get(owner) ?? '') !== r.object_hash) throw new NotPatchable('evidence is left with a path that no longer has its bytes')
  }
  return moved
}
