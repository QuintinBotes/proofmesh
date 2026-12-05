// The areas of a snapshot and the dependencies between them, counted over every file and relationship with no row cap (#1100, FR11060 to FR11063):
// query_graph holds at most 1000 rows and sees only resolved relationships, so `proofmesh docs` asks here instead.
import type { Catalog, SnapshotRow } from '../meshstore/catalog.js'
import { siteCols } from '../meshstore/order.js'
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
    // Millions of import rows on a large repository (#1100 follow-up, FR11111): each row reads only its own columns, its files' areas are
    // worked out once a file, and only the first site of each group is looked up for its line, not every row's.
    const fileOf = new Map((db.prepare('select id, path from file').all() as Array<{ id: string; path: string }>).map((f) => [f.id, { area: areaOf(f.path, 2), test: isTestPath(f.path), path: f.path }]))
    const groups = new Map<string, AreaDependency & { id: string; byte: number }>()
    const rows = db.prepare(`select a.id, a.type, case a.source_kind when 'file' then a.source_id else (select file_id from symbol where id = a.source_id) end as sf,
        case a.target_kind when 'file' then a.target_id when 'symbol' then (select file_id from symbol where id = a.target_id) end as tf,
        json_extract(a.detail, '$.package') as pkg, ${inferredSql('a')} as inferred, ${siteCols(db)}
      from assertion a
      where a.type in ('imports', 'depends_on') and (a.resolution = 'resolved' or (a.resolution in ('candidate', 'ambiguous') and json_extract(a.detail, '$.rule') = 'go_import_path' and json_extract(a.detail, '$.package') is not null))`)
    for (const r of rows.iterate() as Iterable<{ id: string; type: string; sf: string; tf: string | null; pkg: string | null; inferred: number; _path: string | null; _byte: number | null }>) {
      const s = fileOf.get(r.sf), t = r.tf ? fileOf.get(r.tf) : undefined
      if (!s) continue
      const to = t ? t.area : r.pkg !== null ? dirArea(r.pkg) : null, from = s.area
      if (to === null || to === from || s.test || t?.test) continue
      const basis = r.inferred ? 'inferred' : 'observed', key = [from, to, r.type, basis].join('\u0000')
      const path = r._path || s.path, byte = r._path ? r._byte ?? 0 : -1, g = groups.get(key)
      if (!g) groups.set(key, { from, to, type: r.type, basis, sites: 1, path, line: 1, id: r.id, byte })
      else {
        g.sites++
        if (cmp(path, g.path) < 0 || (path === g.path && byte < g.byte)) { g.path = path; g.byte = byte; g.id = r.id }
      }
    }
    const lineOf = db.prepare('select e.start_line as line from assertion_evidence ae join evidence e on e.id = ae.evidence_id where ae.assertion_id = ? order by e.start_byte limit 1')
    const dependencies = [...groups.values()].map(({ id, byte, ...g }) => ({ ...g, line: byte < 0 ? 1 : (lineOf.get(id) as { line: number } | undefined)?.line ?? 1 }))
    return { areas: [...byArea.values()].sort((a, b) => cmp(a.area, b.area)), dependencies }
  } finally { db.close() }
}
