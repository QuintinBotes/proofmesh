// `proofmesh advisories` (#246, FR2160): a person imports OSV advisories another tool wrote (osv-scanner, a database export). Proofmesh
// downloads nothing and holds no vulnerability database; the file is data and reading it runs nothing.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { sha256File } from '../core/hash.js'
import { check } from '../core/schemas.js'
import { Catalog, noSnapshot, type Advisory, type Lockfile } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { manifestPaths } from '../query/advisories.js'

type Specific = { imports?: Array<{ path: string; symbols?: string[] }> }
type Osv = { id: string; summary?: string; aliases?: string[]; affected?: Array<{ package: { ecosystem: string; name: string }; ranges?: Advisory['affected'][number]['ranges']; versions?: string[]; ecosystem_specific?: Specific; database_specific?: Specific }> }

/** The advisories of a list of OSV records or of osv-scanner output, once per id (osv-scanner repeats one for each package it is found in). */
export function readOsv(file: string): Advisory[] {
  let json: Osv[] | { results: Array<{ packages?: Array<{ vulnerabilities?: Osv[] }> }> }
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not an OSV advisory file: ${(e as Error).message}`) }
  const problem = check('advisories/osv.schema.json', json)
  if (problem) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not an OSV advisory file (a list of OSV records or osv-scanner --format json output): ${problem}`)
  const all = Array.isArray(json) ? json : json.results.flatMap((r) => (r.packages ?? []).flatMap((p) => p.vulnerabilities ?? []))
  const out = new Map<string, Advisory>()
  for (const o of all) if (!out.has(o.id)) out.set(o.id, {
    id: o.id, summary: o.summary ?? '', aliases: o.aliases ?? [],
    affected: (o.affected ?? []).map((a) => ({
      ecosystem: a.package.ecosystem, name: a.package.name, ranges: (a.ranges ?? []).map((r) => ({ type: r.type, events: r.events })), versions: a.versions ?? [],
      imports: [...(a.ecosystem_specific?.imports ?? []), ...(a.database_specific?.imports ?? [])].map((i) => ({ path: i.path, symbols: i.symbols ?? [] })),
    })),
  })
  return [...out.values()]
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const names = (v: unknown) => (isObject(v) ? Object.keys(v) : [])

/**
 * The packages an npm lockfile (lockfileVersion 2 or 3) installs: each name's versions, whether the root or a workspace member names it,
 * and for one that none names, the named dependencies that bring it. A lockfile is repository content, so its shape is checked, never trusted.
 */
export function readLockfile(root: string, rel: string): Lockfile | string {
  let text: string, lock: unknown
  try { text = fs.readFileSync(path.join(root, rel), 'utf8'); lock = JSON.parse(text) } catch (e) { return `not read: ${(e as Error).message}` }
  if (!isObject(lock) || typeof lock.lockfileVersion !== 'number' || lock.lockfileVersion < 2 || !isObject(lock.packages)) return 'only lockfileVersion 2 and 3, with a packages map, are read'
  const entries = Object.entries(lock.packages).filter((e): e is [string, Record<string, unknown>] => isObject(e[1]))
  const deps = (v: Record<string, unknown>) => [...names(v.dependencies), ...names(v.optionalDependencies), ...names(v.peerDependencies)]
  const direct = new Set(entries.filter(([k]) => !k.includes('node_modules/')).flatMap(([, v]) => [...deps(v), ...names(v.devDependencies)]))
  const packages = new Map<string, Lockfile['packages'][number]>(), edges = new Map<string, Set<string>>()
  for (const [key, v] of entries) {
    const at = key.lastIndexOf('node_modules/')
    if (at < 0 || v.link === true) continue
    const name = key.slice(at + 'node_modules/'.length), i = text.indexOf(JSON.stringify(key))
    const p = packages.get(name) ?? { name, versions: [], direct: direct.has(name), via: [], line: i < 0 ? 1 : text.slice(0, i).split('\n').length }
    if (typeof v.version === 'string' && !p.versions.includes(v.version)) p.versions.push(v.version)
    packages.set(name, p)
    edges.set(name, new Set([...(edges.get(name) ?? []), ...deps(v)]))
  }
  // shortcut: dependencies are followed by name, not by nested node_modules resolution, so two copies of one name share their edges; resolve by path if that misleads.
  for (const d of [...direct].sort()) {
    const seen = new Set([d]), queue = [d]
    while (queue.length) for (const n of edges.get(queue.shift()!) ?? []) if (!seen.has(n)) { seen.add(n); queue.push(n) }
    for (const n of seen) { const p = packages.get(n); if (p && !p.direct) p.via.push(d) }
  }
  return { path: rel, packages: [...packages.values()].sort((a, b) => (a.name < b.name ? -1 : 1)) }
}

const USAGE = 'usage: proofmesh advisories add <repository> <file> [--name N] | advisories list <repository> | advisories remove <repository> <name>'

export function runAdvisories(dataDir: string, rest: string[], take: (args: string[], flag: string) => string | undefined): number {
  const opts = [...rest], named = take(opts, '--name')
  const catalog = Catalog.open(dataDir)
  try {
    if (opts[0] === 'add' && opts[1] && opts[2]) {
      const repo = catalog.repository(opts[1]), file = path.resolve(opts[2])
      const name = named ?? path.basename(file).replace(/\.json$/, '')
      if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new ProofmeshError('INVALID_ARGUMENT', `--name takes letters, digits, dots, dashes and underscores; got ${name}`)
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
      const advisories = readOsv(file)
      const snapshot = catalog.currentSnapshot(repo.id)
      if (!snapshot) throw noSnapshot(catalog, repo.id)
      const db = openSnapshot(catalog, snapshot)
      let manifests: string[], locks: string[]
      try {
        manifests = manifestPaths(db)
        locks = (db.prepare("select path from file where path = 'package-lock.json' or path like '%/package-lock.json'").all() as Array<{ path: string }>).map((r) => r.path).filter((p) => !/(^|\/)node_modules\//.test(p))
      } finally { db.close() }
      const lockfiles: Lockfile[] = [], unread: string[] = []
      for (const l of locks) { const r = readLockfile(repo.root, l); if (typeof r === 'string') unread.push(`${l}: ${r}`); else lockfiles.push(r) }
      // As for a SARIF file (#30): each manifest's and lockfile's hash as the tree stands now; a file since deleted has none, so the import is stale.
      const files = Object.fromEntries([...new Set([...manifests, ...locks])].sort().map((p) => [p, fs.existsSync(path.join(repo.root, p)) ? sha256File(path.join(repo.root, p)) : '']))
      const a = catalog.addAdvisories(repo.id, { name, path: file, sha256: sha256File(file), advisories, lockfiles, files }, os.userInfo().username)
      const packages = new Set(advisories.flatMap((x) => x.affected.map((p) => `${p.ecosystem}:${p.name}`))).size
      console.log(`Advisory file ${a.name} imported for ${repo.name}: ${advisories.length} advisor${advisories.length === 1 ? 'y' : 'ies'} naming ${packages} package${packages === 1 ? '' : 's'}; ${lockfiles.length ? `versions read from ${lockfiles.map((l) => l.path).join(', ')}` : 'no npm lockfile read'}; by ${a.added_by} at ${a.added_at}`)
      for (const u of unread) console.log(`lockfile ${u}`)
      console.log('Proofmesh downloads nothing and holds no vulnerability database. get_advisories classes each advisory against the snapshot; after a manifest or lockfile changes the import is stale until you import the file again.')
      return 0
    }
    if (opts[0] === 'remove' && opts[1] && opts[2]) {
      const repo = catalog.repository(opts[1])
      console.log(catalog.removeAdvisories(repo.id, opts[2]) ? `advisory file ${opts[2]} removed from ${repo.name}` : `${repo.name} has no advisory file named ${opts[2]}`)
      return 0
    }
    if (opts[0] === 'list' && opts[1]) {
      const repo = catalog.repository(opts[1]), all = catalog.advisoryImports(repo.id)
      if (!all.length) console.log(`no advisory files imported for ${repo.name}`)
      for (const a of all) console.log(`${a.name}  ${a.path}  ${a.advisories.length} advisories, ${a.lockfiles.length} lockfiles read  by ${a.added_by} at ${a.added_at}`)
      return 0
    }
    throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
  } finally {
    catalog.close()
  }
}
