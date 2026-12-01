import type Database from 'better-sqlite3'
import path from 'node:path'
import type { Catalog, RepositoryRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import type { CallInput } from './otlp.js'

export type End = { repository_id: string; stable_key: string; id: string; name: string; path: string; start_line: number; hash: string }
export type ResolvedCall = { from: End; to: End; site: string; count: number }
export type Resolution = { symbol: End } | { reason: 'ambiguous' | 'not_indexed'; candidates: string[] }
const symbols =
  'select s.id, s.stable_key, s.qualified_name as name, s.start_line, f.path, f.content_hash as hash from symbol s join file f on f.id=s.file_id'

/** Resolves a stable key, `file#name`, `file:line` or endpoint name to one indexed symbol, in the repository or a member of its workspace. Call `close` when done. */
export function symbolResolver(catalog: Catalog, repo: RepositoryRow) {
  const available = new Set([
    repo.id,
    ...catalog
      .workspaces()
      .filter((w) => w.members.includes(repo.id))
      .flatMap((w) => w.members),
  ])
  const members = catalog.repositories().filter((r) => available.has(r.id))
  const dbs = new Map<string, Database.Database>()
  const resolve = (raw: string): Resolution => {
    const member = members.find((r) => raw.startsWith(r.name + '::') || raw.startsWith(r.id + '::'))
    const owner = member ?? repo,
      selector = member ? raw.slice(raw.indexOf('::') + 2) : raw
    let db = dbs.get(owner.id)
    if (!db) {
      const snapshot = catalog.currentSnapshot(owner.id)
      if (!snapshot) return { reason: 'not_indexed', candidates: [] }
      db = openSnapshot(catalog, snapshot)
      dbs.set(owner.id, db)
    }
    const find = (where: string, ...args: Array<number | string>) => db.prepare(symbols + ' where ' + where).all(...args) as End[]
    let rows = find('s.stable_key=?', selector)
    if (!rows.length) {
      const named = /^(.+)#([^#]+)$/.exec(selector),
        line = /^(.+):([1-9]\d*)$/.exec(selector)
      const file = (p: string) => (path.isAbsolute(p) ? path.relative(owner.root, p) : path.normalize(p))
      if (named)
        rows = find(
          "f.path=? and (s.name=? or s.qualified_name=? or substr(s.qualified_name,instr(s.qualified_name,':')+1)=?)",
          file(named[1]!),
          named[2]!,
          named[2]!,
          named[2]!,
        )
      else if (line) {
        const r = db
          .prepare(
            symbols.replace('s.id,', 's.end_byte-s.start_byte as width, s.id,') +
              " where f.path=? and s.kind != 'module' and ? between s.start_line and s.end_line order by width",
          )
          .all(file(line[1]!), Number(line[2])) as Array<End & { width: number }>
        rows = r.filter((x) => x.width === r[0]?.width).map(({ width, ...symbol }) => symbol)
      } else rows = find("s.kind='endpoint' and (s.name=? or s.qualified_name=?)", selector, selector)
      // A sqlcommenter `controller#action` names a class and a method, not a file.
      if (!rows.length && named) {
        const method = `${named[1]}.${named[2]}`
        rows = find("s.qualified_name=? or s.qualified_name like ? or substr(s.qualified_name,instr(s.qualified_name,':')+1)=?", method, `%.${method}`, method)
      }
    }
    if (rows.length !== 1) return { reason: rows.length ? 'ambiguous' : 'not_indexed', candidates: rows.map((r) => r.stable_key).sort() }
    return { symbol: { ...rows[0]!, repository_id: owner.id } }
  }
  return { resolve, close: () => { for (const db of dbs.values()) db.close() } }
}

export function resolveCalls(catalog: Catalog, repo: RepositoryRow, calls: CallInput[]) {
  const { resolve, close } = symbolResolver(catalog, repo)
  const cache = new Map<string, Resolution>()
  const pairs: ResolvedCall[] = [],
    failures = new Map<string, Exclude<Resolution, { symbol: End }>>()
  try {
    for (const c of calls) {
      for (const raw of [c.from, c.to])
        if (!cache.has(raw)) {
          const r = resolve(raw)
          cache.set(raw, r)
          if ('reason' in r) failures.set(raw, r)
        }
      const from = cache.get(c.from)!,
        to = cache.get(c.to)!
      if ('symbol' in from && 'symbol' in to) pairs.push({ from: from.symbol, to: to.symbol, site: c.site ?? '', count: c.count })
    }
    return { pairs, failures }
  } finally {
    close()
  }
}

type Stored = { caller: string; callee: string; count: number; source: string; window_from: string; window_to: string; site: string }
export type RuntimeCall = {
  from: End
  to: End
  count: number
  source: string
  window: { from: string; to: string }
  site?: string
  stale: boolean
  also_static: boolean
}
export const absenceNote = 'Imported calls describe their observation window. An absent call may still occur.'

/** Read against the requested snapshot. Other repository endpoints use a pinned workspace side when supplied. */
export function runtimeCalls(
  catalog: Catalog,
  repository: string,
  db: Database.Database,
  keys?: string[],
  side?: (id: string) => Database.Database | undefined,
): RuntimeCall[] {
  if (keys && !keys.length) return []
  const selector = (column: string) => keys ? ` and ${column} in (${keys.map(() => '?').join(',')})` : ''
  const rows = catalog.db
    .prepare(
      'select * from observation_call where (from_repo=?' +
        selector('from_key') +
        ') or (to_repo=?' +
        selector('to_key') +
        ') order by source,window_from,window_to,from_key,to_key,site',
    )
    .all(repository, ...(keys ?? []), repository, ...(keys ?? [])) as Stored[]
  const opened = new Map<string, Database.Database>()
  const get = (repo: string) => {
    if (repo === repository) return db
    if (side) return side(repo)
    const snap = catalog.currentSnapshot(repo)
    if (snap && !opened.has(repo)) opened.set(repo, openSnapshot(catalog, snap))
    return opened.get(repo)
  }
  const ends = new Map<string, End | undefined>()
  function current(e: End) {
    const k = JSON.stringify([e.repository_id, e.stable_key])
    if (!ends.has(k))
      ends.set(
        k,
        get(e.repository_id)
          ?.prepare(symbols + ' where s.stable_key=?')
          .get(e.stable_key) as End | undefined,
      )
    return ends.get(k)
  }
  try {
    return rows.map((r) => {
      const from: End = JSON.parse(r.caller),
        to: End = JSON.parse(r.callee)
      const f = current(from),
        t = current(to)
      const also_static = !!(
        f &&
        t &&
        from.repository_id === to.repository_id &&
        get(from.repository_id)!
          .prepare("select 1 from edge where src=? and dst=? and type='calls' and resolution='resolved'")
          .get(f.id, t.id)
      )
      return {
        from: { ...from, id: f?.id ?? from.id },
        to: { ...to, id: t?.id ?? to.id },
        stale: f?.hash !== from.hash || t?.hash !== to.hash,
        also_static,
        source: r.source,
        count: r.count,
        window: { from: r.window_from, to: r.window_to },
        ...(r.site ? { site: r.site } : {}),
      }
    })
  } finally {
    for (const d of opened.values()) d.close()
  }
}
