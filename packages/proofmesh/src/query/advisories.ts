// Imported OSV advisories classed against the snapshot (#246, FR2161 to FR2165): matched to the module graph by ecosystem and name, to the
// versions read at import, and to the code's imports of and calls into the package. Proofmesh downloads nothing. Only reachable is evidence;
// no class says the vulnerable code cannot run.
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { sha256File } from '../core/hash.js'
import type { Advisory, AdvisoryImportRecord } from '../meshstore/catalog.js'
import { packageUse, type PackageSite } from './external-usage.js'

export const CLASSES = ['reachable', 'possibly_reachable', 'imported_not_called', 'package_used', 'package_unused', 'transitive_only', 'not_affected', 'ecosystem_not_read'] as const
export type AdvisoryClass = (typeof CLASSES)[number]
/** The OSV ecosystems whose versions Proofmesh reads, by their module graph name: npm from package-lock.json, Go from go.mod. */
const ECOSYSTEMS = new Map([['npm', 'npm'], ['Go', 'go']] as const)

type Evidence = { kind: 'call' | 'import' | 'manifest' | 'lockfile'; path: string; line: number; name: string; symbol?: string; basis: 'observed' | 'inferred' }
export type AdvisoryRow = {
  id: string; summary: string; aliases: string[]; import: string; package: { ecosystem: string; name: string; versions: string[] }; class: AdvisoryClass
  notes: string[]; symbols: string[]; via: string[]; evidence: Evidence[]
  /** Each call matching an affected symbol and the symbol making it: where a path from an entry point ends, and the rows impact answers count. */
  calls: Array<{ caller: string; site: Evidence }>
}

const SEMVER = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
/** Semantic version order (npm, and Go modules less their v), or null when either is not a version; a prerelease sorts before its release. */
export function compareVersions(a: string, b: string): number | null {
  const x = SEMVER.exec(a), y = SEMVER.exec(b)
  if (!x || !y) return null
  for (let i = 1; i <= 3; i++) { const d = Number(x[i] ?? 0) - Number(y[i] ?? 0); if (d) return Math.sign(d) }
  const p = x[4]?.split('.'), q = y[4]?.split('.')
  if (!p || !q) return p ? -1 : q ? 1 : 0
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const m = p[i], n = q[i]
    if (m === undefined || n === undefined) return m === undefined ? -1 : 1
    const d = /^\d+$/.test(m) && /^\d+$/.test(n) ? Number(m) - Number(n) : /^\d+$/.test(m) ? -1 : /^\d+$/.test(n) ? 1 : m < n ? -1 : m > n ? 1 : 0
    if (d) return Math.sign(d)
  }
  return 0
}

/** Whether a version is affected by its explicit versions or SEMVER and ECOSYSTEM ranges (OSV's evaluation); null when that cannot be told. */
export function affects(version: string, a: Advisory['affected'][number]): boolean | null {
  if (a.versions.some((v) => v === version || compareVersions(v, version) === 0)) return true
  const ranges = a.ranges.filter((r) => r.type !== 'GIT')
  if (!ranges.length) return a.versions.length ? false : null
  let unknown = false
  for (const r of ranges) {
    const at = (e: Record<string, string>) => Object.values(e)[0]!
    if (r.events.some((e) => compareVersions(at(e), version) === null)) { unknown = true; continue }
    let hit = false
    for (const e of [...r.events].sort((e, f) => compareVersions(at(e), at(f))!)) {
      const c = compareVersions(at(e), version)!
      if ('introduced' in e) { if (c <= 0) hit = true } else if ('last_affected' in e) { if (c < 0) hit = false } else if (c <= 0) hit = false
    }
    if (hit) return true
  }
  return unknown ? null : false
}

const within = (module: string, pkg: string) => module === pkg || module.startsWith(`${pkg}/`)
// shortcut: a Go package is taken to be named for its import path's last element (less a /vN suffix); an import alias is missed. Read the alias from the import when the adapter records it.
const goName = (p: string) => { const parts = p.split('/'); return /^v\d+$/.test(parts.at(-1)!) && parts.length > 1 ? parts.at(-2)! : parts.at(-1)! }
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** One row per advisory and affected package of every import, reachable first. */
export function classifyAdvisories(db: Database.Database, imports: AdvisoryImportRecord[]): AdvisoryRow[] {
  const declared = db.prepare(`select a.site_path as path, min(e.start_line) as line, json_extract(a.detail, '$.version') as version from assertion a join external_symbol x on x.id = a.target_id
    join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id where a.type = 'depends_on_package' and x.module = ? and x.name = ? group by a.id order by path, line`)
  const uses = new Map<string, ReturnType<typeof packageUse>>(), rows: AdvisoryRow[] = []
  for (const imp of imports) for (const adv of imp.advisories) for (const aff of adv.affected) {
    const row: AdvisoryRow = { id: adv.id, summary: adv.summary, aliases: adv.aliases, import: imp.name, package: { ecosystem: aff.ecosystem, name: aff.name, versions: [] }, class: 'ecosystem_not_read', notes: [], symbols: [...new Set(aff.imports.flatMap((i) => i.symbols))].sort(), via: [], evidence: [], calls: [] }
    rows.push(row)
    const eco = ECOSYSTEMS.get(aff.ecosystem as 'npm')
    if (!eco) continue
    const set = (c: AdvisoryClass, evidence: Evidence[], ...notes: string[]) => { row.class = c; row.evidence = evidence; row.notes.push(...notes) }
    const manifests = declared.all(eco, aff.name) as Array<{ path: string; line: number; version: string | null }>
    const locked = eco === 'npm' ? imp.lockfiles.flatMap((l) => l.packages.filter((p) => p.name === aff.name).map((p) => ({ ...p, path: l.path }))) : []
    row.package.versions = [...new Set(eco === 'go' ? manifests.flatMap((m) => (m.version ? [m.version] : [])) : locked.flatMap((p) => p.versions))].sort()
    const sources: Evidence[] = [
      ...manifests.map((m) => ({ kind: 'manifest' as const, path: m.path, line: m.line, name: m.version ? `${aff.name}@${m.version}` : aff.name, basis: 'observed' as const })),
      ...locked.map((p) => ({ kind: 'lockfile' as const, path: p.path, line: p.line, name: `${aff.name}@${p.versions.join(',')}`, basis: 'observed' as const })),
    ]
    if (!sources.length) { set('not_affected', [], 'not_a_dependency'); continue }
    const hits = row.package.versions.map((v) => affects(v, aff))
    if (hits.length && hits.every((h) => h === false)) { set('not_affected', sources, 'version_outside_range'); continue }
    if (!hits.length || hits.includes(null)) row.notes.push('version_not_compared')
    if (!manifests.length && !locked.some((p) => p.direct)) {
      row.via = [...new Set(locked.flatMap((p) => p.via))].sort()
      set('transitive_only', sources, 'calls_inside_dependencies_not_seen')
      continue
    }
    const key = `${eco}\u0000${aff.name}`, use = uses.get(key) ?? packageUse(db, eco, aff.name)
    uses.set(key, use)
    const site = (kind: 'call' | 'import', basis: 'observed' | 'inferred') => (s: PackageSite): Evidence => ({ kind, path: s.path, line: s.line, name: kind === 'call' ? `${s.module}:${s.name}` : s.module, ...(kind === 'call' && s.caller ? { symbol: s.caller } : {}), basis })
    const imported = use.imports.map(site('import', 'observed'))
    if (!row.symbols.length) {
      const used = imported.length > 0 || use.calls.some((c) => c.resolution === 'resolved_external')
      set(used ? 'package_used' : 'package_unused', used ? imported : sources, 'no_symbols_in_advisory')
      continue
    }
    // An advisory's import path names the module a call resolved to; the package's own name stands for any of its modules.
    const inPath = (module: string, p: string) => module === p || (p === aff.name && within(module, aff.name))
    const resolved = use.calls.filter((c) => c.resolution === 'resolved_external' && aff.imports.some((i) => inPath(c.module, i.path) && i.symbols.includes(c.name)))
    // A call that did not resolve matches by the name it calls, in a file importing that path (and, in Go, through that package's name): inferred.
    const named = use.calls.flatMap((c) => {
      const i = c.resolution === 'resolved_external' ? undefined : aff.imports.find((x) => x.symbols.includes(c.name.split(/[.:]/).pop()!)
        && use.imports.some((s) => s.file_id === c.file_id && inPath(s.module, x.path)) && (eco !== 'go' || c.qualifier === goName(x.path)))
      return i ? [{ ...c, module: i.path }] : []
    })
    row.calls = [...resolved.map((c) => ({ caller: c.source_id, site: site('call', 'observed')(c) })), ...named.map((c) => ({ caller: c.source_id, site: site('call', 'inferred')(c) }))]
    if (row.calls.length) set(resolved.length ? 'reachable' : 'possibly_reachable', row.calls.map((c) => c.site))
    else if (imported.length) set('imported_not_called', imported)
    else set('package_unused', sources)
  }
  return rows.sort((a, b) => CLASSES.indexOf(a.class) - CLASSES.indexOf(b.class) || cmp(a.id, b.id) || cmp(a.package.name, b.package.name) || cmp(a.import, b.import))
}

/** How many advisories each symbol calls an affected symbol of; empty, and no snapshot read, when nothing was imported (SC-003). */
export function advisoryCounts(db: Database.Database, imports: AdvisoryImportRecord[]): Map<string, number> {
  const by = new Map<string, Set<string>>()
  if (imports.length) for (const r of classifyAdvisories(db, imports)) for (const { caller } of r.calls) by.set(caller, (by.get(caller) ?? new Set()).add(r.id))
  return new Map([...by].map(([k, v]) => [k, v.size]))
}

/** The manifests that name npm and Go dependencies: package.json and go.mod files. */
export const manifestPaths = (db: Database.Database): string[] =>
  (db.prepare("select distinct a.site_path as p from assertion a join external_symbol x on x.id = a.target_id where a.type = 'depends_on_package' and x.module in ('npm', 'go') order by p").all() as Array<{ p: string }>).map((r) => r.p)

/**
 * The manifests and lockfiles changed since the import (FR2160): a file the snapshot indexes by its content there, as for SARIF (#30), and a
 * lockfile, which it does not index, as the tree stands. A manifest the snapshot has and the import did not record counts as changed.
 */
export function staleFiles(db: Database.Database, root: string, imp: AdvisoryImportRecord): string[] {
  const indexed = db.prepare("select content_hash from file where path = ? and disposition = 'indexed'")
  const now = (p: string) => (indexed.get(p) as { content_hash: string } | undefined)?.content_hash ?? (fs.existsSync(path.join(root, p)) ? sha256File(path.join(root, p)) : '')
  return [...new Set([...Object.keys(imp.files), ...manifestPaths(db)])].filter((p) => !Object.hasOwn(imp.files, p) || now(p) !== imp.files[p]).sort()
}
