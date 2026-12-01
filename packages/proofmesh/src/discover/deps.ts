// #623: after an index, say where the source of the dependencies and services it found lives, so a person can index it too. Package
// repositories are read OFFLINE from metadata already on disk (node_modules, the NuGet, Cargo and Maven caches, site-packages), each row
// citing its file; internal services come from calls_service boundaries no member is, through the service identity map (#590) or a
// configured org. Nothing is fetched and nothing is cloned here: `deps add` is the only path that clones, on a person's command.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { Catalog, noSnapshot } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { packageImportCounts } from '../query/external-usage.js'
import { loadServiceMap, servicesNamed } from '../services/identity.js'
import { serviceMatches } from '../links/index.js'
import { githubName, nameTokens } from './index.js'

export type Reach = { kind: 'package' | 'service'; name: string; ecosystem?: string; sites: number; source: string; inferred: boolean; via: string }
export type Suggestion = { repository: string; github: string; sites: number; inferred: boolean; reaches: Reach[] }
export type Suggestions = { anchor: { repository_id: string; name: string; snapshot_id: string }; org: string | null; suggestions: Suggestion[]; declined: number }

const GITHUB = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=$|[/#?"'<\s])/i
const github = (text: string | undefined): string | null => { const m = text && GITHUB.exec(text); return m ? `${m[1]}/${m[2]}` : null }
const read = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
const list = (dir: string): string[] => { try { return fs.readdirSync(dir).sort() } catch { return [] } }
const highest = (names: string[]) => [...names].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)

type Found = { github: string; file: string }
type Dep = { module: string; name: string; version: string | null; site: string }

/** Each ecosystem's resolver: the GitHub repository its metadata on disk names, and the file that says so. Anything missing from disk is null. */
export const RESOLVERS: Record<string, (d: Dep, root: string) => Found | null> = {
  npm(d, root) {
    for (let dir = path.dirname(path.join(root, d.site)); ; dir = path.dirname(dir)) {
      const file = path.join(dir, 'node_modules', d.name, 'package.json'), text = read(file)
      if (text) {
        let repo: unknown
        try { repo = (JSON.parse(text) as { repository?: unknown }).repository } catch { return null }
        const url = typeof repo === 'string' ? repo : (repo as { url?: string } | undefined)?.url
        // npm's shorthand: "owner/name" and "github:owner/name".
        const g = github(url) ?? (url && /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(url)?.[1]) ?? null
        return g ? { github: g, file } : null
      }
      if (dir === root || path.dirname(dir) === dir || !dir.startsWith(root)) return null
    }
  },
  nuget(d) {
    const base = path.join(process.env.NUGET_PACKAGES ?? path.join(os.homedir(), '.nuget', 'packages'), d.name.toLowerCase())
    const versions = list(base), version = d.version && versions.includes(d.version.toLowerCase()) ? d.version.toLowerCase() : highest(versions)
    const nuspec = version && list(path.join(base, version)).find((f) => f.endsWith('.nuspec'))
    if (!nuspec) return null
    const file = path.join(base, version, nuspec), text = read(file) ?? ''
    const g = github(/<repository\b[^>]*\burl="([^"]+)"/i.exec(text)?.[1]) ?? github(/<projectUrl>([^<]+)</i.exec(text)?.[1])
    return g ? { github: g, file } : null
  },
  go(d) {
    const m = /^github\.com\/([\w.-]+)\/([\w.-]+)/.exec(d.name)
    return m ? { github: `${m[1]}/${m[2]}`, file: d.site } : null
  },
  cargo(d) {
    const registry = path.join(process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo'), 'registry', 'src')
    for (const index of list(registry)) {
      const dir = highest(list(path.join(registry, index)).filter((n) => n.startsWith(`${d.name}-`) && /^\d/.test(n.slice(d.name.length + 1))))
      const file = dir && path.join(registry, index, dir, 'Cargo.toml'), g = file && github(/^\s*repository\s*=\s*"([^"]+)"/m.exec(read(file) ?? '')?.[1])
      if (file && g) return { github: g, file }
    }
    return null
  },
  pypi(d, root) {
    const norm = (s: string) => s.toLowerCase().replace(/[-_.]+/g, '_')
    for (const venv of ['.venv', 'venv', 'env']) {
      const sites = [path.join(root, venv, 'Lib', 'site-packages'), ...list(path.join(root, venv, 'lib')).map((p) => path.join(root, venv, 'lib', p, 'site-packages'))]
      for (const site of sites) {
        const dist = list(site).find((n) => n.endsWith('.dist-info') && norm(n.slice(0, n.indexOf('-'))) === norm(d.name))
        const file = dist && path.join(site, dist, 'METADATA'), text = file && read(file)
        if (!text) continue
        const urls = [...text.matchAll(/^Project-URL:\s*[^,\n]*,\s*(\S+)/gim)].map((m) => m[1]), home = /^Home-page:\s*(\S+)/im.exec(text)?.[1]
        const g = [...urls, home].map(github).find(Boolean)
        if (g) return { github: g, file }
      }
    }
    return null
  },
  maven(d) {
    const [group, artifact] = d.name.split(':')
    if (!group || !artifact) return null
    const base = path.join(os.homedir(), '.m2', 'repository', ...group.split('.'), artifact)
    const version = d.version && list(base).includes(d.version) ? d.version : highest(list(base).filter((v) => fs.existsSync(path.join(base, v, `${artifact}-${v}.pom`))))
    const file = version && path.join(base, version, `${artifact}-${version}.pom`), scm = file && /<scm>([\s\S]*?)<\/scm>/.exec(read(file) ?? '')?.[1]
    const g = github(scm || undefined)
    return file && g ? { github: g, file } : null
  },
}

const cite = (root: string, file: string) => (path.isAbsolute(file) && !path.relative(root, file).startsWith('..') ? path.relative(root, file) : file).split(path.sep).join('/')

/** `BillingService` → billing, `inv-sync` → inv-sync: the repository name a service name suggests, without a trailing Service. */
const kebab = (name: string) => { const t = nameTokens(name); if (t.length > 1 && t.at(-1) === 'service') t.pop(); return t.join('-') }

/** The repository of a service name: a `owner/name` the service map declares, else `<org>/<name>` from the name, which only a name match supports. */
function serviceRepository(name: string, org: string | null, declared: { repository: string; declared_in: string }[]): { github: string; inferred: boolean; via: string; file: string } | null {
  const named = declared.find((s) => s.repository.includes('/'))
  if (named) return { github: named.repository.replace(/^github\.com\//, ''), inferred: false, via: 'service map', file: `${named.declared_in}:.proofmesh/services.yaml` }
  const repo = declared[0]?.repository ?? kebab(name).replace(new RegExp(`^${org?.toLowerCase()}-`), '')
  return org && repo ? { github: `${org}/${repo}`, inferred: true, via: declared.length ? `service map names ${repo}; org ${org}` : `name matches org ${org}`, file: declared.length ? `${declared[0]!.declared_in}:.proofmesh/services.yaml` : 'service name' } : null
}

const declinedFile = (dataDir: string) => path.join(dataDir, 'deps-declined.json')
function declinedOf(dataDir: string, repositoryId: string): Set<string> {
  try { return new Set((JSON.parse(fs.readFileSync(declinedFile(dataDir), 'utf8')) as Record<string, string[]>)[repositoryId] ?? []) } catch { return new Set() }
}
/** Remembers that a person declined a suggestion for this repository, so it is not offered again. */
export function decline(dataDir: string, repositoryId: string, github: string): void {
  let all: Record<string, string[]> = {}
  try { all = JSON.parse(fs.readFileSync(declinedFile(dataDir), 'utf8')) } catch { /* none yet */ }
  all[repositoryId] = [...new Set([...(all[repositoryId] ?? []), github.toLowerCase()])].sort()
  fs.writeFileSync(declinedFile(dataDir), JSON.stringify(all, null, 2) + '\n')
}

/** Ranked source repositories of what the repository's current snapshot depends on, outside its workspaces. Reads the snapshot and files on disk only. */
export function suggestDeps(dataDir: string, repository: string, opts: { org?: string } = {}): Suggestions {
  const catalog = Catalog.open(dataDir)
  try {
    const repo = catalog.repository(repository), snapshot = catalog.currentSnapshot(repo.id)
    if (!snapshot) throw noSnapshot(catalog, repo.id)
    const members = new Map([repo, ...catalog.workspaces().filter((w) => w.members.includes(repo.id)).flatMap((w) => w.members.map((m) => catalog.repository(m)))].map((r) => [r.id, r]))
    const have = new Set([...members.values()].map((r) => githubName(r.root)?.toLowerCase()).filter(Boolean))
    const org = opts.org ?? process.env.PROOFMESH_ORG ?? githubName(repo.root)?.split('/')[0] ?? null
    const map = loadServiceMap(catalog, [...members.values()].filter((m) => catalog.currentSnapshot(m.id)))
    const reaches: Array<Reach & { github: string }> = []
    const db = openSnapshot(catalog, snapshot)
    try {
      const deps = db.prepare(`select x.module, x.name, json_extract(a.detail, '$.version') as version, a.site_path as site from assertion a join external_symbol x on x.id = a.target_id
        where a.type = 'depends_on_package' order by x.module, x.name, a.site_path`).all() as Dep[]
      const seen = new Map<string, { dep: Dep; declarations: number }>()
      for (const d of deps) { const k = `${d.module}:${d.name}`, e = seen.get(k); if (e) e.declarations++; else seen.set(k, { dep: d, declarations: 1 }) }
      const importsOf = { npm: packageImportCounts(db, 'npm'), go: packageImportCounts(db, 'go') }
      for (const { dep, declarations } of seen.values()) {
        const found = RESOLVERS[dep.module]?.(dep, repo.root)
        if (!found) continue
        const imports = dep.module === 'npm' || dep.module === 'go' ? importsOf[dep.module](dep.name) : 0
        reaches.push({ kind: 'package', name: dep.name, ecosystem: dep.module, sites: imports || declarations, source: cite(repo.root, found.file), inferred: false, via: `${dep.module} metadata`, github: found.github })
      }
      const named = new Map<string, number>()
      for (const r of db.prepare("select t.qualified_name as name, count(*) as n from assertion a join symbol t on t.id = a.target_id where a.type = 'calls_service' and t.kind = 'service' group by t.qualified_name").all() as Array<{ name: string; n: number }>) named.set(r.name, r.n)
      // A channel a service's declared names list is a messages boundary to that service.
      for (const r of db.prepare("select t.qualified_name as name, count(*) as n from assertion a join symbol t on t.id = a.target_id where a.type = 'publishes' and t.kind = 'channel' group by t.qualified_name").all() as Array<{ name: string; n: number }>) {
        const channel = r.name.replace(/^[a-z]+:/, '')
        if (servicesNamed(map, channel).length) named.set(channel, (named.get(channel) ?? 0) + r.n)
      }
      for (const [name, sites] of named) {
        const declared = servicesNamed(map, name)
        if ([...members.values()].some((m) => serviceMatches(name, m.name) || declared.some((s) => s.repository === m.name))) continue
        const r = serviceRepository(name, org, declared)
        if (r) reaches.push({ kind: 'service', name, sites, source: r.file, inferred: r.inferred, via: r.via, github: r.github })
      }
    } finally { db.close() }
    const declined = declinedOf(dataDir, repo.id), byRepo = new Map<string, Suggestion>()
    let skipped = 0
    for (const { github: g, ...reach } of reaches) {
      const key = g.toLowerCase()
      if (have.has(key)) continue
      if (declined.has(key)) { skipped++; continue }
      const s = byRepo.get(key) ?? { repository: g, github: `github.com/${g}`, sites: 0, inferred: true, reaches: [] }
      s.sites += reach.sites; s.inferred &&= reach.inferred; s.reaches.push(reach); byRepo.set(key, s)
    }
    const suggestions = [...byRepo.values()].sort((a, b) => b.sites - a.sites || a.repository.localeCompare(b.repository))
    return { anchor: { repository_id: repo.id, name: repo.name, snapshot_id: snapshot.id }, org, suggestions, declined: skipped }
  } finally { catalog.close() }
}

export const suggestionLine = (s: Suggestion) => `${s.sites} ${s.reaches.some((r) => r.kind === 'service') ? 'call site' : 'site'}${s.sites === 1 ? '' : 's'} reach ${s.reaches[0]!.name} (${s.github})${s.inferred ? ' inferred' : ''}`

/** The accept command for a suggestion, as printed by the CLI and the plugin's hook. */
export const acceptCommand = (anchor: string, s: Suggestion) => `proofmesh deps add ${s.repository} --from ${anchor} --into <dir>`

export function formatSuggestions(d: Suggestions, limit: number): string[] {
  const lines: string[] = []
  for (const s of d.suggestions.slice(0, limit)) {
    lines.push(suggestionLine(s))
    for (const r of s.reaches) lines.push(`  ${r.kind} ${r.name}${r.ecosystem ? ` (${r.ecosystem})` : ''}: ${r.sites} site${r.sites === 1 ? '' : 's'}, ${r.via}${r.inferred ? ', inferred' : ''}, from ${r.source}`)
    lines.push(`  accept: ${acceptCommand(d.anchor.name, s)}   decline: proofmesh deps decline ${d.anchor.name} ${s.repository}`)
  }
  return lines
}

/** Clones with the person's own gh credentials (Proofmesh stores none), registers, indexes through `index`, adds to the workspace and re-links. */
export async function addDep(dataDir: string, o: { github: string; into: string; from?: string; workspace?: string; by: string; clone: (nameWithOwner: string, into: string) => string; index: (repositoryId: string) => Promise<number>; link: (catalog: Catalog, workspace: string) => number }): Promise<number> {
  const github = o.github.replace(/^(https:\/\/)?github\.com\//, '')
  if (!/^[\w.-]+\/[\w.-]+$/.test(github)) throw new ProofmeshError('INVALID_ARGUMENT', `name the repository as owner/repo or github.com/owner/repo; got ${o.github}`)
  const catalog = Catalog.open(dataDir)
  let workspace = o.workspace
  try {
    const anchor = o.from ? catalog.repository(o.from) : undefined
    if (anchor && !workspace) {
      const own = catalog.workspaces().filter((w) => w.members.includes(anchor.id))
      if (own.length > 1) throw new ProofmeshError('INVALID_ARGUMENT', `${anchor.name} is in workspaces ${own.map((w) => w.name).join(', ')}; name one with --workspace`)
      workspace = own[0]?.name ?? anchor.name
    }
    const dir = o.clone(github, o.into)
    console.log(`cloned ${github} into ${dir}`)
    const repo = catalog.addRepository(dir)
    console.log(`registered ${repo.name} as ${repo.id}`)
    catalog.close()
    const code = await o.index(repo.id)
    if (code !== 0) return code
    const again = Catalog.open(dataDir)
    try {
      if (!workspace) { console.log('not added to a workspace; name one with --workspace (or --from <repository>) to link it'); return 0 }
      again.addToWorkspace(workspace, [...(anchor ? [anchor.id] : []), repo.id], o.by)
      console.log(`added ${repo.name} to workspace ${workspace}`)
      return o.link(again, workspace)
    } finally { again.close() }
  } finally { try { catalog.close() } catch { /* already closed */ } }
}
