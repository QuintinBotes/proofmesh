import type Database from 'better-sqlite3'

export type UsageGroup = 'module' | 'type' | 'member'
export type UsageRow = { key: string; module: string; call_sites: number; files: number; projects: number; external_ids: number; sample_sites: Array<{ path: string; line: number }>; resolution?: 'unresolved'; reason?: 'dependency_missing' }

/** A closed generic named by its open definition: `Config<Order>.Property` and `Config<Invoice>.Property` become `Config<…>.Property`. */
export function foldGenerics(name: string): string {
  let out = '', depth = 0
  for (const c of name) {
    if (c === '<') { if (depth++ === 0) out += '<…'; continue }
    if (c === '>') { if (--depth === 0) out += '>'; continue }
    if (depth === 0) out += c
  }
  return out
}

/** The type of an external member name: `Ns.Type.Member` and the constructor `Ns.Type..ctor` are `Ns.Type`; a name with no dot stands for itself. */
function typeOf(name: string): string {
  if (name.endsWith('..ctor')) return name.slice(0, -'..ctor'.length)
  let depth = 0
  for (let i = name.length - 1; i >= 0; i--) {
    const c = name[i]
    if (c === '>') depth++
    else if (c === '<') depth--
    else if (c === '.' && depth === 0) return name.slice(0, i)
  }
  return name
}

/**
 * Call sites into code outside the repository, grouped by module, type or member: how many sites, in how many files and projects,
 * with a few sample sites. Only resolved external calls count: a call that does not bind names no external.
 */
export function externalUsage(db: Database.Database, o: { module?: string; prefix?: string; groupBy: UsageGroup; fold: boolean; includeTests: boolean; pathPrefix?: string }): { rows: UsageRow[]; totals: { call_sites: number; files: number; projects: number; groups: number } } {
  const projectOfFile = new Map<string, string>()
  for (const r of db.prepare("select m.file_id, p.qualified_name from assertion a join symbol p on p.id = a.source_id join symbol m on m.id = a.target_id where a.type = 'contains' and p.kind in ('project', 'package') and m.kind = 'module'").all() as Array<{ file_id: string; qualified_name: string }>) if (!projectOfFile.has(r.file_id)) projectOfFile.set(r.file_id, r.qualified_name)
  const sites = db.prepare(`select x.id as ext, x.module, x.name, f.id as file_id, f.path, e.start_line as line from assertion a join external_symbol x on x.id = a.target_id
      join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    where a.type = 'calls' and a.resolution = 'resolved_external' and (? is null or x.module = ?) and (? is null or x.name like ? escape '\\')
      and (? is null or f.path like ? escape '\\')${o.includeTests ? '' : ' and pm_is_test(f.path) = 0'}
    order by f.path, e.start_line`).all(o.module ?? null, o.module ?? null, o.prefix ?? null, o.prefix ? `${like(o.prefix)}%` : null, o.pathPrefix ?? null, o.pathPrefix ? `${like(o.pathPrefix)}%` : null) as Array<{ ext: string; module: string; name: string; file_id: string; path: string; line: number }>
  const groups = new Map<string, { module: string; sites: number; files: Set<string>; projects: Set<string>; ids: Set<string>; samples: Array<{ path: string; line: number }> }>()
  for (const s of sites) {
    const name = o.fold ? foldGenerics(s.name) : s.name
    const key = o.groupBy === 'module' ? s.module : o.groupBy === 'type' ? typeOf(name) : name
    let g = groups.get(`${s.module}\u0000${key}`)
    if (!g) groups.set(`${s.module}\u0000${key}`, (g = { module: s.module, sites: 0, files: new Set(), projects: new Set(), ids: new Set(), samples: [] }))
    g.sites++
    g.files.add(s.file_id)
    g.projects.add(projectOfFile.get(s.file_id) ?? '')
    g.ids.add(s.ext)
    if (g.samples.length < 3) g.samples.push({ path: s.path, line: s.line })
  }
  // Calls through a name imported from a package that is not installed bind to nothing: they are rows of their own, not in the totals (#1076).
  const missing = new Map<string, { module: string; key: string; sites: number; files: Set<string>; projects: Set<string>; samples: Array<{ path: string; line: number }> }>()
  for (const s of db.prepare(`select json_extract(a.detail, '$.package_specifier') as module, json_extract(a.detail, '$.imported_name') as name, f.id as file_id, f.path, e.start_line as line
      from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    where a.type = 'calls' and a.resolution = 'unresolved' and a.reason = 'dependency_missing' and json_extract(a.detail, '$.package_specifier') is not null
      and (? is null or json_extract(a.detail, '$.package_specifier') = ?) and (? is null or json_extract(a.detail, '$.imported_name') like ? escape '\\')
      and (? is null or f.path like ? escape '\\')${o.includeTests ? '' : ' and pm_is_test(f.path) = 0'}
    order by f.path, e.start_line`).all(o.module ?? null, o.module ?? null, o.prefix ?? null, o.prefix ? `${like(o.prefix)}%` : null, o.pathPrefix ?? null, o.pathPrefix ? `${like(o.pathPrefix)}%` : null) as Array<{ module: string; name: string; file_id: string; path: string; line: number }>) {
    const key = o.groupBy === 'module' ? s.module : s.name
    let g = missing.get(`${s.module}\u0000${key}`)
    if (!g) missing.set(`${s.module}\u0000${key}`, (g = { module: s.module, key, sites: 0, files: new Set(), projects: new Set(), samples: [] }))
    g.sites++
    g.files.add(s.file_id)
    g.projects.add(projectOfFile.get(s.file_id) ?? '')
    if (g.samples.length < 3) g.samples.push({ path: s.path, line: s.line })
  }
  const rows: UsageRow[] = [...groups].map(([k, g]) => ({ key: k.split('\u0000')[1]!, module: g.module, call_sites: g.sites, files: g.files.size, projects: [...g.projects].filter(Boolean).length, external_ids: g.ids.size, sample_sites: g.samples }))
    .sort((a, b) => b.call_sites - a.call_sites || (a.key < b.key ? -1 : 1))
  rows.push(...[...missing.values()].map((g): UsageRow => ({ key: g.key, module: g.module, call_sites: g.sites, files: g.files.size, projects: [...g.projects].filter(Boolean).length, external_ids: 0, sample_sites: g.samples, resolution: 'unresolved', reason: 'dependency_missing' }))
    .sort((a, b) => b.call_sites - a.call_sites || (a.key < b.key ? -1 : 1)))
  return {
    rows,
    totals: { call_sites: sites.length, files: new Set(sites.map((s) => s.file_id)).size, projects: new Set(sites.map((s) => projectOfFile.get(s.file_id)).filter(Boolean)).size, groups: groups.size },
  }
}

const like = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

export type PackageSite = { resolution: string; source_id: string; caller: string | null; module: string; name: string; qualifier: string | null; file_id: string; path: string; line: number }

/**
 * Where code of one ecosystem uses a package (#246): its import sites, and its calls into the package with the module and name each resolved
 * to. A call that did not resolve is returned, with the name it calls, only from a file that imports the package; the caller decides whether
 * that name is one it asks about.
 */
export function packageUse(db: Database.Database, ecosystem: 'npm' | 'go', pkg: string): { imports: PackageSite[]; calls: PackageSite[] } {
  const sites = (inner: string, outer: string, ...params: unknown[]) => db.prepare(`select * from (select a.resolution, a.source_id, s.qualified_name as caller,
      coalesce(x.module, json_extract(a.detail, '$.module')) as module, coalesce(x.name, json_extract(a.detail, '$.callee')) as name, json_extract(a.detail, '$.qualifier') as qualifier,
      f.id as file_id, f.path, min(e.start_line) as line
    from assertion a left join external_symbol x on x.id = a.target_id left join symbol s on s.id = a.source_id
      join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    where (f.language = 'go') = ? and ${inner} group by a.id) where ${outer} order by path, line, name`).all(ecosystem === 'go' ? 1 : 0, ...params) as PackageSite[]
  const inPackage = "(module = ? or module like ? escape '\\')", under = `${like(pkg)}/%`
  const imports = sites("a.type = 'imports' and a.resolution in ('resolved_external', 'unresolved')", inPackage, pkg, under)
  const files = [...new Set(imports.map((s) => s.file_id))]
  const calls = [
    ...sites("a.type = 'calls' and a.resolution = 'resolved_external'", inPackage, pkg, under),
    ...(files.length ? sites(`a.type = 'calls' and a.resolution in ('unresolved', 'candidate', 'ambiguous') and f.id in (${files.map(() => '?').join(',')})`, 'name is not null', ...files) : []),
  ]
  return { imports, calls }
}

/**
 * `packageUse(db, ecosystem, pkg).imports.length` for every package at once, from one pass over the import sites (#702): asking per package
 * scanned every import and call site once for each dependency. A module counts for the package it equals, and, as LIKE does, for every
 * ASCII-case-insensitive `pkg/` prefix of it.
 */
export function packageImportCounts(db: Database.Database, ecosystem: 'npm' | 'go'): (pkg: string) => number {
  const exact = new Map<string, number>(), under = new Map<string, number>()
  const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())
  const rows = db.prepare(`select module, count(*) as n from (select coalesce(x.module, json_extract(a.detail, '$.module')) as module
      from assertion a left join external_symbol x on x.id = a.target_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    where (f.language = 'go') = ? and a.type = 'imports' and a.resolution in ('resolved_external', 'unresolved') group by a.id) where module is not null group by module`).all(ecosystem === 'go' ? 1 : 0) as Array<{ module: string; n: number }>
  for (const { module, n } of rows) {
    exact.set(module, (exact.get(module) ?? 0) + n)
    for (let i = module.indexOf('/'); i >= 0; i = module.indexOf('/', i + 1)) { const p = lower(module.slice(0, i)); under.set(p, (under.get(p) ?? 0) + n) }
  }
  return (pkg) => (exact.get(pkg) ?? 0) + (under.get(lower(pkg)) ?? 0)
}
