// Hotspots (FR2000 to FR2005): the files and symbols that changed most often in a window of git history, each with its dependents. History
// is read along the first-parent line, so a merge counts once, by its diff against its first parent; a symbol counts a commit only when
// the commit changes a line inside it (line-history.ts). Computed at query time and cached per snapshot; the snapshot format is unchanged.
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { DEFAULT_WINDOW, readHistory, type History, type Window } from '../indexer/history.js'
import { lineChurn, type Churn } from '../indexer/line-history.js'
import { USE_TYPES } from './structure.js'

export const MAX_FILES_PER_COMMIT = 100
type Available = Extract<History, { available: true }>
export type FileHotspot = { path: string; line: number; commits: number; lines_added: number | null; lines_deleted: number | null; last_changed: string; dependents: number; renamed_from?: string }
export type SymbolHotspot = { id: string; kind: string; name: string; qualified_name: string; path: string; line: number; commits: number; lines_added: number; lines_deleted: number; last_changed: string; dependents: number }

/** The history hotspots read: the snapshot's commit backwards along the first-parent line. */
export const hotspotHistory = (root: string, commit: string | null | undefined, window: Window = DEFAULT_WINDOW) => readHistory(root, commit, window, true)

/** Per file, by its path at the window's end: the commits that change it, their lines, the newest one's date and the name before its newest rename. */
export function fileChurn(history: Available, max: number): { files: Map<string, Churn>; bulk: number } {
  const files = new Map<string, Churn>()
  let bulk = 0
  for (const c of history.commits) {
    // A formatter run or a licence header touches everything: it says nothing about where change concentrates.
    if (c.files.length > max) { bulk++; continue }
    for (const f of c.files) {
      const n = files.get(f.path) ?? { commits: 0, lines_added: 0, lines_deleted: 0, last_changed: new Date(c.time * 1000).toISOString() }
      n.commits++
      // A binary change has no line counts, so neither has the file.
      n.lines_added = n.lines_added === null || f.added === null ? null : n.lines_added + f.added
      n.lines_deleted = n.lines_deleted === null || f.deleted === null ? null : n.lines_deleted + f.deleted
      if (f.renamed_from !== undefined && n.renamed_from === undefined) n.renamed_from = f.renamed_from
      files.set(f.path, n)
    }
  }
  return { files, bulk }
}

const CACHE_SIZE = 16
const cache = new Map<string, Map<string, Churn>>()
/** Line churn of the given symbols, cached per snapshot, window and set of files asked for. */
export function symbolChurn(db: Database.Database, root: string, snapshot: string, history: Available, max: number, ids: string[], read: (hash: string) => Buffer | undefined): Map<string, Churn> {
  if (!ids.length) return new Map()
  const rows = db.prepare(`select s.id, f.path, s.start_line, s.end_line, f.content_hash from symbol s join file f on f.id = s.file_id where s.id in (select value from json_each(?)) and f.content_hash is not null order by s.id`)
    .all(JSON.stringify(ids)) as Array<{ id: string; path: string; start_line: number; end_line: number; content_hash: string }>
  const key = createHash('sha256').update(JSON.stringify([root, snapshot, history.commit, history.window, max, rows.map((r) => r.id)])).digest('hex')
  const hit = cache.get(key)
  if (hit) return hit
  const counts = lineChurn(root, history, rows, max, read)
  cache.set(key, counts)
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
  return counts
}

const uses = `e.resolution = 'resolved' and e.src <> e.dst and e.type in (${USE_TYPES.map((t) => `'${t}'`).join(', ')})`
/** Per file, the other files holding a symbol that uses one of its symbols through a resolved relationship. */
export const fileDependents = (db: Database.Database): Map<string, number> => new Map((db.prepare(`select fd.path, count(distinct ss.file_id) as n from edge e join symbol ss on ss.id = e.src join symbol sd on sd.id = e.dst join file fd on fd.id = sd.file_id
  where ${uses} and ss.file_id <> sd.file_id group by fd.path`).all() as Array<{ path: string; n: number }>).map((r) => [r.path, r.n]))
/** Per symbol, the distinct symbols that use it through a resolved relationship: find_hubs' fan_in. */
export const symbolDependents = (db: Database.Database): Map<string, number> => new Map((db.prepare(`select e.dst as id, count(distinct e.src) as n from edge e join symbol ss on ss.id = e.src join symbol sd on sd.id = e.dst
  where ${uses} group by e.dst`).all() as Array<{ id: string; n: number }>).map((r) => [r.id, r.n]))

const byCommits = (a: { commits: number; path: string; line: number; name?: string }, b: typeof a) =>
  b.commits - a.commits || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || ((a.name ?? '') < (b.name ?? '') ? -1 : (a.name ?? '') > (b.name ?? '') ? 1 : 0))

/** The file rows: every file of the snapshot a counted commit changed, ordered by commits, then path. */
export function fileHotspots(db: Database.Database, history: Available, max: number, keep: (path: string) => boolean): { rows: FileHotspot[]; bulk: number } {
  const { files, bulk } = fileChurn(history, max), dependents = fileDependents(db), held = db.prepare('select 1 from file where path = ?')
  const rows = [...files].filter(([p]) => keep(p) && held.get(p)).map(([path, c]): FileHotspot => ({ path, line: 1, ...c, dependents: dependents.get(path) ?? 0 }))
  return { rows: rows.sort(byCommits), bulk }
}

/** The symbol rows: every symbol but modules (the file rows) whose lines a counted commit changed, ordered by commits, then path and line. */
export function symbolHotspots(db: Database.Database, root: string, snapshot: string, history: Available, max: number, keep: (path: string) => boolean, read: (hash: string) => Buffer | undefined): { rows: SymbolHotspot[]; bulk: number } {
  const { files, bulk } = fileChurn(history, max)
  const changed = [...files.keys()].filter(keep)
  const symbols = db.prepare(`select s.id, s.kind, s.name, s.qualified_name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind <> 'module' and f.path in (select value from json_each(?))`)
    .all(JSON.stringify(changed)) as Array<Omit<SymbolHotspot, 'commits' | 'lines_added' | 'lines_deleted' | 'last_changed' | 'dependents'>>
  const counts = symbolChurn(db, root, snapshot, history, max, symbols.map((s) => s.id), read), dependents = symbolDependents(db)
  const rows = symbols.flatMap((s) => { const c = counts.get(s.id); return c ? [{ ...s, commits: c.commits, lines_added: c.lines_added!, lines_deleted: c.lines_deleted!, last_changed: c.last_changed, dependents: dependents.get(s.id) ?? 0 }] : [] })
  return { rows: rows.sort(byCommits), bulk }
}

/** The limitations every hotspots answer carries: what was read and how it was counted, and why history may be missing or short. */
export function hotspotNotes(history: History, level: 'file' | 'symbol', max: number, bulk: number): string[] {
  if (!history.available) return [`no_history: ${history.reason}, so no change counts are known.`]
  const n = history.commits.length, w = 'days' in history.window ? `${history.window.days} days` : `${history.window.commits} commits`
  return [
    ...(history.shallow ? [`history_shallow: the repository is a shallow clone, so only the ${n} commit${n === 1 ? '' : 's'} it holds were read; counts may be low.`] : []),
    `Counted from ${n} commit${n === 1 ? '' : 's'} along the first-parent line back from ${history.commit.slice(0, 12)} over a window of ${w}: a merge counts once, by its diff against its first parent; renames are followed. History ends at that commit, so edits the snapshot holds that were never committed are not counted.`,
    level === 'symbol'
      ? 'A symbol counts each commit whose diff changes a line inside its range, traced back from its range in the snapshot; a symbol that only moved because lines above it changed is not counted. dependents is the distinct symbols that use it through a resolved relationship (find_hubs\' fan_in).'
      : 'dependents is the other files holding a symbol that uses one of the file\'s symbols through a resolved relationship.',
    ...(bulk ? [`${bulk} commit${bulk === 1 ? '' : 's'} touching more than ${max} files ${bulk === 1 ? 'was' : 'were'} skipped.`] : []),
    ...(history.capped ? [`The window holds more commits than the ${n} read; the oldest are left out.`] : []),
  ]
}
