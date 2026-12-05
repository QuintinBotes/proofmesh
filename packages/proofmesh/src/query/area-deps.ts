// The areas of a snapshot and the dependencies between them, counted over every file and relationship with no row cap (#1100, FR11060 to FR11063):
// query_graph holds at most 1000 rows and sees only resolved relationships, so `proofmesh docs` asks here instead.
import type { Catalog, SnapshotRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { inferredSql } from './basis.js'
import { areaOf } from './galaxy.js'
import { isTestPath } from './tests.js'

export type AreaFile = { area: string; files: number; first: string }
/** The dependencies of one area on another through one relationship type and basis: how many sites, and the first one. */
export type AreaDependency = { from: string; to: string; type: string; basis: 'observed' | 'inferred'; sites: number; path: string; line: number }

/** The area of a directory: that of a file in it (the first two directories, or (root) for the top directory). */
const dirArea = (dir: string) => (dir === '.' || dir === '' ? '(root)' : dir.split('/').slice(0, 2).join('/'))
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Every area with its indexed non-test files, and the cross-area imports and project dependencies. A relationship counts when it is resolved,
 * or when it is a Go import of a package of the module itself: its candidates are all files of one directory, so it reaches that area exactly (FR10901).
 * Any other candidate or ambiguous row names no single area and is not counted.
 */
export function areaFacts(catalog: Catalog, snapshot: SnapshotRow): { areas: AreaFile[]; dependencies: AreaDependency[] } {
  const db = openSnapshot(catalog, snapshot)
  try {
    const byArea = new Map<string, AreaFile>()
    for (const f of db.prepare("select path from file where disposition = 'indexed' order by path").iterate() as Iterable<{ path: string }>) {
      if (isTestPath(f.path)) continue
      const area = areaOf(f.path, 2), a = byArea.get(area)
      if (a) a.files++
      else byArea.set(area, { area, files: 1, first: f.path })
    }
    const groups = new Map<string, AreaDependency>()
    const rows = db.prepare(`select a.type, sf.path as sp, tf.path as tp, json_extract(a.detail, '$.package') as pkg, ${inferredSql('a')} as inferred,
        (select ef.path from assertion_evidence ae join evidence e on e.id = ae.evidence_id join file ef on ef.id = e.file_id where ae.assertion_id = a.id order by e.start_byte limit 1) as at,
        (select e.start_line from assertion_evidence ae join evidence e on e.id = ae.evidence_id where ae.assertion_id = a.id order by e.start_byte limit 1) as line
      from assertion a
      left join symbol ss on ss.id = a.source_id left join symbol ts on ts.id = a.target_id
      join file sf on sf.id = case a.source_kind when 'file' then a.source_id else ss.file_id end
      left join file tf on tf.id = case a.target_kind when 'file' then a.target_id when 'symbol' then ts.file_id end
      where a.type in ('imports', 'depends_on') and (a.resolution = 'resolved' or (a.resolution in ('candidate', 'ambiguous') and json_extract(a.detail, '$.rule') = 'go_import_path' and json_extract(a.detail, '$.package') is not null))`)
    for (const r of rows.iterate() as Iterable<{ type: string; sp: string; tp: string | null; pkg: string | null; inferred: number; at: string | null; line: number | null }>) {
      const to = r.tp ? areaOf(r.tp, 2) : r.pkg !== null ? dirArea(r.pkg) : null, from = areaOf(r.sp, 2)
      if (to === null || to === from || isTestPath(r.sp) || (r.tp && isTestPath(r.tp))) continue
      const basis = r.inferred ? 'inferred' : 'observed', key = [from, to, r.type, basis].join('\u0000')
      const path = r.at ?? r.sp, line = r.line ?? 1, g = groups.get(key)
      if (!g) groups.set(key, { from, to, type: r.type, basis, sites: 1, path, line })
      else {
        g.sites++
        if (cmp(path, g.path) < 0 || (path === g.path && line < g.line)) { g.path = path; g.line = line }
      }
    }
    return { areas: [...byArea.values()].sort((a, b) => cmp(a.area, b.area)), dependencies: [...groups.values()] }
  } finally { db.close() }
}
