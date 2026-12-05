import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import { canonicalJson, sha256 } from '../core/hash.js'
import { openLinkFile } from '../links/index.js'
import { Catalog, type Deployment, type RepositoryRow, type SnapshotRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { hasBodyHash, pairUp, type Sym } from '../query/compare.js'
import { EvidenceStore } from '../evidence/store.js'
import { terrainArea } from '../query/galaxy.js'
import { PRACTICE_DETECTOR_VERSION, practiceSitesOf, repositoryDefinitions, starter, type Practice } from '../query/practices.js'
import { loadPiiRules, piiColumns } from '../query/pii.js'
import { findTables } from '../query/table-reach.js'
import { sameCommit } from '../observations/deploys.js'
import { loadServiceMap, type ServiceMap } from '../services/identity.js'
import { label, may, named, type ExportPolicy, type Withheld } from './export-policy.js'

// An incremental feed of top-level entities for an organisational knowledge graph (#587). Keys are
// `<kind>:<repository name>:<name>` (docs/proofmesh/operations.md, "Entity ids") and do not change between snapshots; nothing is sent anywhere. A service the repositories' service map
// declares (#590) is keyed by its canonical id, `service:<namespace>/<name>`, and its workloads by that id in place of the repository name.
// Redaction (#596): the repository record and the summary facts are counts and always leave; any other entity leaves only when the allowlist names its repository and kind, and is
// otherwise counted in `withheld`. A repository the allowlist does not name is called by its catalog id in every key.
/** Where and when a fact's commit was live (#592): per service and environment, from its deploy to the next deploy of another commit (null while it is live). */
export type Environment = { service: string; env: string; valid_from: string; valid_to: string | null }
export type Fact = { service?: string; practice: string; value: number; fact_id: string; definition_hash: string; tool_version: string; detector_version?: string; evidence: string; environments?: Environment[] | null }
export type Entity = { pii?: string[]; key: string; kind: string; name: string; path: string | null; sites: number | null; from: string | null; to: string | null; rule: string | null; type: string | null; confidence: number | null; fact: Fact | null }
type Stamp = { snapshot: string; commit: string | null; commit_time: string | null; link_file: string | null }
const KINDS = ['endpoint', 'channel', 'table', 'env_var', 'workload']
const blank = { path: null, sites: null, from: null, to: null, rule: null, type: null, confidence: null, fact: null }

// Summary facts (#589): counts the graph answers in one hop. The definition is its SQL, so changing it changes the definition hash.
// Practice adoption (#595) is two facts per practice, below: its sites and the covered ones, each carrying the detector version. shortcut: no read/write split of tables (the graph has none) and no conformance (#585); add a definition here when it lands.
// A fact is scoped to the files under a directory (@scope, '' for the whole repository); a channel is placed by the file of its publishing or consuming site.
const within = (column: string) => `(@scope = '' or ${column} = @scope or substr(${column}, 1, length(@scope) + 1) = @scope || '/')`
const FACTS: Record<string, { sql: string; kinds: string[] }> = {
  endpoints_exposed: { sql: `select count(distinct s.qualified_name) from symbol s join file f on f.id = s.file_id where s.kind = 'endpoint' and ${within('f.path')}`, kinds: ['endpoint'] },
  tables: { sql: `select count(distinct lower(s.qualified_name)) from symbol s join file f on f.id = s.file_id where s.kind = 'table' and ${within('f.path')}`, kinds: ['table'] },
  channels_published: { sql: `select count(distinct t.id) from assertion a join symbol t on t.id = a.target_id where a.type = 'publishes' and t.kind = 'channel' and ${within('a.site_path')}`, kinds: ['channel'] },
  channels_consumed: { sql: `select count(distinct t.id) from assertion a join symbol t on t.id = a.target_id where a.type = 'consumes' and t.kind = 'channel' and ${within('a.site_path')}`, kinds: ['channel'] },
}

// What rename detection compares (#591): each entity as the `compare_snapshots` symbol that pairs a rename or move by body hash (#7).
// An area is its files' content hashes, so a renamed directory of unchanged files pairs; one file is too little to tell from a copy.
type Shapes = Map<string, Sym>
const shape = (key: string, kind: string, name: string, path: string, body_hash: string | null, body_tokens: number | null): Sym => ({ id: key, name, qualified_name: name, kind, path, stable_key: key, body_hash, body_tokens, signature: null, start_line: 0, end_line: 0 })

function snapshotEntities(db: Database.Database, repo: RepositoryRow, snapshot: SnapshotRow, commit: string | null, toolVersion: string, services: ServiceMap, p: ExportPolicy, w: Withheld, events: Deployment[], store: EvidenceStore): { entities: Map<string, Entity>; shapes: Shapes } {
  const out = new Map<string, Entity>()
  const shapes: Shapes = new Map()
  const add = (e: Partial<Entity> & Pick<Entity, 'key' | 'kind' | 'name'>) => out.set(e.key, { ...blank, ...e })
  const name = label(p, repo)
  // A withheld entity is counted and takes no part in rename pairing, so a rename never names it.
  const put = (e: Partial<Entity> & Pick<Entity, 'key' | 'kind' | 'name'>, sym?: Sym) => { if (!may(p, repo, e.kind)) { w.kinds[e.kind] = (w.kinds[e.kind] ?? 0) + 1; return }; add(e); if (sym) shapes.set(e.key, sym) }
  add({ key: `repository:${name}`, kind: 'repository', name })
  const declared = services.services.filter((s) => s.repository === repo.name)
  const mine = may(p, repo, 'service') ? declared : []
  for (const s of declared) put({ key: s.id, kind: 'service', name: s.id, path: s.path })
  const areas = new Map<string, string[]>()
  for (const f of db.prepare("select path, content_hash from file where disposition = 'indexed'").all() as Array<{ path: string; content_hash: string | null }>) { const a = terrainArea(f.path); areas.set(a, [...(areas.get(a) ?? []), f.content_hash ?? f.path]) }
  for (const [a, hashes] of areas) {
    put({ key: `area:${name}:${a}`, kind: 'area', name: a }, hashes.length > 1 ? shape(`area:${name}:${a}`, 'area', a, '', sha256(hashes.sort().join('\n')), Number.MAX_SAFE_INTEGER) : undefined)
  }
  const rules = may(p, repo, 'table') ? loadPiiRules(repo.root, repo.name) : undefined
  const hashes = hasBodyHash(db) ? 'min(s.body_hash) as hash, min(s.body_tokens) as tokens' : 'null as hash, null as tokens'
  const sql = `select s.kind, s.qualified_name as name, min(f.path) as path, count(*) as sites, ${hashes} from symbol s join file f on f.id = s.file_id
    where s.kind in (${KINDS.map(() => '?').join(',')}) group by s.kind, s.qualified_name`
  for (const r of db.prepare(sql).all(...KINDS) as Array<{ kind: string; name: string; path: string; sites: number; hash: string | null; tokens: number | null }>) {
    const key = `${r.kind}:${(r.kind === 'workload' ? mine.find((s) => s.workloads.includes(r.name.split('/').pop()!))?.id : undefined) ?? name}:${r.name}`
    // PII tags (#614) ride on the table record, so they leave only when the allowlist lets the table leave: the tags of its columns, never a column name.
    const pii = r.kind === 'table' && may(p, repo, 'table') ? [...new Set(findTables(db, r.name.split('.').pop()!, true).filter((t) => t.qualified_name === r.name).flatMap((t) => piiColumns(db, store, rules!, t).flatMap((c) => c.tags)))].sort() : []
    put({ key, kind: r.kind, name: r.name, path: r.path, sites: r.sites, ...(pii.length ? { pii } : {}) }, shape(key, r.kind, r.name, r.path, r.hash, r.tokens))
  }
  // Redaction (#596): environments and deploy times leave only with the `deployment` kind of a listed repository, and are otherwise counted.
  const deployed = environmentsOf(events, commit), allowed = may(p, repo, 'deployment')
  if (deployed?.length && !allowed) w.kinds.deployment = (w.kinds.deployment ?? 0) + deployed.length
  const environments = deployed && !allowed ? undefined : deployed
  // One fact set per declared service (#638), over the files under its path, so a monorepo's services each have their own counts and deployments. A repository that declares none, or whose
  // allowlist does not name its `service` kind (a service id is a name), has one set for the whole repository, keyed by its name.
  const sets = mine.length ? mine.map((s) => ({ name: s.id, scope: path.posix.normalize(s.path).replace(/^\.$|^\.\/|\/$/g, ''), service: s.id })) : [{ name, scope: '', service: undefined }]
  // A repository's own practices.yaml overrides a starter of the same name; one that breaks its schema is find_practice's to report, so the starter stands here.
  let mineOwn: Practice[] = []
  try { mineOwn = repositoryDefinitions(repo) } catch { /* the starter stands */ }
  const defs = [...starter().filter((s) => !mineOwn.some((o) => o.name === s.name)), ...mineOwn]
  // One pass over the assertions answers every practice (#1177); counts-only exports need no more.
  const found = practiceSitesOf(db, store, defs, false)
  const adopted = defs.map((def, i) => ({ def, sites: found[i]!.sites }))
  for (const set of sets) {
    const own = environments && set.service ? environments.filter((e) => e.service === set.service) : environments
    for (const [practice, f] of Object.entries(FACTS)) {
      const definition_hash = sha256(f.sql)
      const evidence = JSON.stringify({ tool: 'find_symbols', arguments: { repository_id: repo.id, snapshot_id: snapshot.id, kinds: f.kinds, ...(set.scope ? { path_prefix: set.scope } : {}) } })
      const fact = { ...(set.service ? { service: set.service } : {}), practice, value: db.prepare(f.sql).pluck().get({ scope: set.scope }) as number, fact_id: sha256(canonicalJson([set.name, practice, commit, definition_hash, toolVersion])), definition_hash, tool_version: toolVersion, evidence, ...(own === undefined ? {} : { environments: own }) }
      add({ key: `summary:${set.name}:${practice}`, kind: 'summary', name: practice, fact })
    }
    for (const { def, sites } of adopted) {
      const inScope = sites.filter((s) => set.scope === '' || s.path === set.scope || s.path.startsWith(`${set.scope}/`))
      const definition_hash = sha256(JSON.stringify(def))
      const evidence = JSON.stringify({ tool: 'find_practice', arguments: { practice: def.name, repository_id: repo.id } })
      for (const [suffix, value] of [['sites', inScope.length], ['covered', inScope.filter((s) => s.coverage === 'covered').length]] as const) {
        const practice = `${def.name.replaceAll('-', '_')}_${suffix}`
        const fact = { ...(set.service ? { service: set.service } : {}), practice, value, fact_id: sha256(canonicalJson([set.name, practice, commit, definition_hash, toolVersion, PRACTICE_DETECTOR_VERSION])), definition_hash, tool_version: toolVersion, detector_version: PRACTICE_DETECTOR_VERSION, evidence, ...(own === undefined ? {} : { environments: own }) }
        add({ key: `summary:${set.name}:${practice}`, kind: 'summary', name: practice, fact })
      }
    }
  }
  return { entities: out, shapes }
}

function linkEntities(catalog: Catalog, linkFileId: string, repo: RepositoryRow, p: ExportPolicy, w: Withheld): Map<string, Entity> {
  const record = catalog.linkFile(linkFileId)
  if (!record) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `link file ${linkFileId} is not in the catalog`)
  const links = openLinkFile(catalog, record)
  const members = new Map<string, { db: Database.Database; name: string; id: string }>()
  try {
    for (const m of links.prepare('select repository_id, snapshot_id, name from member').all() as Array<{ repository_id: string; snapshot_id: string; name: string }>) {
      const snapshot = catalog.snapshot(m.snapshot_id)
      if (!snapshot) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `member snapshot ${m.snapshot_id} of link file ${linkFileId} is not in the catalog`)
      members.set(m.repository_id, { db: openSnapshot(catalog, snapshot), name: m.name, id: m.repository_id })
    }
    const keyOf = (repoId: string, symbolId: string) => {
      const m = members.get(repoId), s = m?.db.prepare('select kind, qualified_name as name from symbol where id = ?').get(symbolId) as { kind: string; name: string } | undefined
      return s ? `${s.kind}:${label(p, m!)}:${s.name}` : null
    }
    const out = new Map<string, Entity>()
    for (const l of links.prepare("select * from link where resolution = 'resolved' and (source_repository_id = ? or target_repository_id = ?)").all(repo.id, repo.id) as Array<{ type: string; rule: string; source_repository_id: string; source_symbol_id: string; target_repository_id: string; target_symbol_id: string; confidence: number; detail: string | null }>) {
      // A link a declared service resolved has no target symbol: its end is the service's canonical id.
      const declared = (JSON.parse(l.detail ?? '{}').services ?? []) as string[]
      const from = keyOf(l.source_repository_id, l.source_symbol_id), to = keyOf(l.target_repository_id, l.target_symbol_id) ?? (declared.length === 1 ? declared[0]! : null)
      if (!from || !to) continue
      // A link names both of its repositories, and a declared end names a service: each must be allowed, or the link is only counted.
      const ends = [members.get(l.source_repository_id), members.get(l.target_repository_id)]
      if (!p.kinds.includes('link') || !ends.every((m) => m && named(p, m)) || (to.startsWith('service:') && !p.kinds.includes('service'))) {
        w.kinds.link = (w.kinds.link ?? 0) + 1
        for (const m of ends) if (m && !named(p, m)) w.repositories.add(m.id)
        continue
      }
      const key = `link:${l.rule}:${l.type}:${from}->${to}`
      out.set(key, { ...blank, key, kind: 'link', name: key, from, to, rule: l.rule, type: l.type, confidence: l.confidence })
    }
    return out
  } finally {
    links.close()
    for (const m of members.values()) m.db.close()
  }
}

function commitTime(root: string, commit: string | null): string | null {
  if (!commit) return null
  const r = spawnSync('git', ['-C', root, 'show', '-s', '--format=%cI', commit], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() || null : null
}

/**
 * The environments a commit was live in, from the imported deploy events: each run of deploys of the commit in a service and environment is one entry. `null` when no event is imported,
 * so a fact that was never deployed (`[]`) is told from one nobody can say anything about.
 */
export function environmentsOf(events: Deployment[], commit: string | null): Environment[] | null {
  if (!events.length) return null
  const out: Environment[] = [], groups = new Map<string, Deployment[]>()
  for (const e of events) { const k = JSON.stringify([e.service, e.env]); groups.set(k, [...(groups.get(k) ?? []), e]) }
  for (const g of groups.values()) {
    const sorted = g.sort((a, b) => Date.parse(a.deployed_at) - Date.parse(b.deployed_at))
    for (let i = 0; i < sorted.length; i++) {
      if (!commit || !sameCommit(sorted[i]!.commit, commit) || (i > 0 && sameCommit(sorted[i - 1]!.commit, commit))) continue
      const next = sorted.slice(i + 1).find((e) => !sameCommit(e.commit, commit))
      out.push({ service: sorted[i]!.service, env: sorted[i]!.env, valid_from: sorted[i]!.deployed_at, valid_to: next?.deployed_at ?? null })
    }
  }
  return out.sort((a, b) => (`${a.service}/${a.env}/${a.valid_from}` < `${b.service}/${b.env}/${b.valid_from}` ? -1 : 1))
}

const digest = (e: Entity) => sha256(canonicalJson(e))

function gather(catalog: Catalog, repo: RepositoryRow, snapshot: SnapshotRow, linkFile: string | null, toolVersion: string, services: ServiceMap, p: ExportPolicy, w: Withheld) {
  const events = catalog.deployments(repo.id)
  const db = openSnapshot(catalog, snapshot)
  try {
    const git = db.prepare("select value from meta where key = 'git'").pluck().get() as string | undefined
    const commit: string | null = JSON.parse(git ?? '{}').commit ?? null
    const { entities, shapes } = snapshotEntities(db, repo, snapshot, commit, toolVersion, services, p, w, events, new EvidenceStore(catalog.dataDir))
    if (!named(p, repo)) w.repositories.add(repo.id)
    if (linkFile) for (const [k, v] of linkEntities(catalog, linkFile, repo, p, w)) entities.set(k, v)
    return { entities, shapes, stamp: { snapshot: snapshot.id, commit, commit_time: commitTime(repo.root, commit), link_file: linkFile } as Stamp }
  } finally { db.close() }
}

const PHRASE: Record<string, string> = { calls_endpoint: 'calls', messages: 'messages' }

// Utopia's open extraction contract for a `statements` source (docs/decisions/0054 in deeplethe/utopia): one POST body per line,
// `e` things as [name, kind, named], `s` statements as [quote, subject, phrase, object, value, qualifiers, when, ended].
function utopia(e: Entity, repo: string, stamp: Stamp, removed: boolean, supersedes: string | null = null, renamedFrom: string | null = null) {
  const body = { external_id: e.key, ...(stamp.commit_time ? { doc_time: stamp.commit_time } : {}) }
  if (removed) return { ...body, deleted: true, e: [], s: [], n: [] }
  const quals = { snapshot: stamp.snapshot, ...(renamedFrom ? { renamed_from: renamedFrom } : {}), ...(stamp.commit ? { commit: stamp.commit } : {}), ...(e.path ? { path: e.path } : {}), ...(e.rule ? { rule: e.rule } : {}), ...(e.confidence != null ? { confidence: String(e.confidence) } : {}), ...(e.pii ? { pii: e.pii.join(',') } : {}) }
  if (e.kind === 'link') return { ...body, e: [[e.from, e.from!.split(':')[0], true], [e.to, e.to!.split(':')[0], true]], s: [[null, e.from, PHRASE[e.type!] ?? e.type!.replaceAll('_', ' '), e.to, null, quals, null, null]], n: [] }
  // The same external_id sent again at a later doc_time is the next version of the fact, so the supersession travels as a qualifier.
  if (e.fact) { const f = e.fact; return { ...body, e: [f.service ? [f.service, 'service', true] : [`repository:${repo}`, 'repository', true]], s: [[null, f.service ?? `repository:${repo}`, f.practice.replaceAll('_', ' '), null, String(f.value), { ...quals, ...Object.fromEntries((f.environments ?? []).map((x) => [`deployed:${x.service}:${x.env}`, `${x.valid_from}/${x.valid_to ?? ''}`])), fact_id: f.fact_id, definition_hash: f.definition_hash, tool_version: f.tool_version, ...(f.detector_version ? { detector_version: f.detector_version } : {}), evidence: f.evidence, ...(supersedes ? { supersedes } : {}) }, null, null]], n: [] } }
  if (e.kind === 'repository') return { ...body, e: [[e.key, 'repository', true]], s: [[null, e.key, 'has commit', null, stamp.commit ?? '', quals, null, null]], n: [] }
  return { ...body, e: [[e.key, e.kind, true], [`repository:${repo}`, 'repository', true]], s: [[null, e.key, 'belongs to', `repository:${repo}`, null, quals, null, null]], n: [] }
}

export function exportEntities(catalog: Catalog, repo: RepositoryRow, snapshot: SnapshotRow, o: { format: string; out: string; version: string; policy: ExportPolicy; workspace?: string; since?: string }) {
  const withheld: Withheld = { kinds: {}, repositories: new Set() }, rname = label(o.policy, repo)
  let linkFile: string | null = null
  if (o.workspace) {
    const ws = catalog.workspace(o.workspace)
    if (!ws.members.includes(repo.id)) throw new ProofmeshError('INVALID_ARGUMENT', `${repo.name} is not a member of workspace ${o.workspace}`)
    linkFile = catalog.latestLinkFile(ws.name)?.id ?? null
    if (!linkFile) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `no link file for workspace ${ws.name}; run "proofmesh workspace link ${ws.name}" first`)
  }
  // The map is read from the snapshots of the repositories in scope (#638): the exported one for the repository itself, so an export of a snapshot is reproducible from it; --since reads the earlier snapshot's own map.
  const scope = o.workspace ? catalog.workspace(o.workspace).members.map((id) => catalog.repository(id)) : [repo]
  const mapAt = (s: SnapshotRow) => loadServiceMap(catalog, scope, new Map([[repo.id, s]]))
  const now = gather(catalog, repo, snapshot, linkFile, o.version, mapAt(snapshot), o.policy, withheld)
  let before: Map<string, Entity> | null = null
  // Old key -> new key for each entity a rename or move carried to another key (#591), by the pairing compare_snapshots uses.
  const renamed = new Map<string, string>()
  let sinceStamp: { snapshot: string; link_file: string | null } | null = null
  if (o.since) {
    // --since names an earlier export (its header says which snapshot and link file it was cut from) or a snapshot id.
    let base = { snapshot: o.since, link_file: null as string | null, tool_version: o.version }
    if (fs.existsSync(o.since)) {
      let head: Record<string, unknown> = {}
      try { head = JSON.parse(fs.readFileSync(o.since, 'utf8').split('\n', 1)[0]!) } catch { /* rejected below */ }
      if (head.record !== 'header' || head.format !== 'proofmesh.entities') throw new ProofmeshError('INVALID_ARGUMENT', '--since must be an entities export (a utopia export has no header; name a snapshot id instead)')
      if (head.repository !== rname) throw new ProofmeshError('INVALID_ARGUMENT', `--since was exported from ${String(head.repository)}, not ${rname}`)
      base = { snapshot: String(head.snapshot), link_file: (head.link_file as string | null) ?? null, tool_version: String(head.tool_version ?? o.version) }
    }
    const old = catalog.snapshot(base.snapshot)
    if (!old || old.repository_id !== repo.id) throw new ProofmeshError('NOT_FOUND', `snapshot ${base.snapshot} is not a retained snapshot of ${repo.name}; export in full instead`)
    // A link file that is gone or was not exported is compared as empty: its links are sent again, none removed.
    const baseLinks = linkFile && base.link_file && catalog.linkFile(base.link_file) ? base.link_file : null
    const was = gather(catalog, repo, old, baseLinks, base.tool_version, mapAt(old), o.policy, { kinds: {}, repositories: new Set() })
    before = was.entities
    const gone = [...was.shapes.values()].filter((x) => !now.shapes.has(x.id)), came = [...now.shapes.values()].filter((x) => !was.shapes.has(x.id))
    for (const pair of pairUp(came, gone).paired) renamed.set(pair.base.id, pair.head.id)
    sinceStamp = { snapshot: old.id, link_file: baseLinks }
  }
  // A fact is never recomputed against a newer tree: the header says whether the checked-out commit has moved past the snapshot's.
  const head = spawnSync('git', ['-C', repo.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim() || null
  const lines: string[] = []
  if (o.format === 'entities') lines.push(JSON.stringify({ record: 'header', format: 'proofmesh.entities', version: 1, repository: rname, workspace: o.workspace ?? null, tool_version: o.version, head_commit: head, stale: head !== now.stamp.commit, ...now.stamp, since: sinceStamp, full: !before, withheld: { kinds: withheld.kinds, repositories: [...withheld.repositories].sort() } }))
  const sorted = (m: Map<string, Entity>) => [...m.values()].sort((a, b) => (a.key < b.key ? -1 : 1))
  let upserts = 0, removals = 0
  for (const e of sorted(now.entities)) {
    const prior = before?.get(e.key)
    if (prior && digest(prior) === digest(e)) continue
    upserts++
    // A new commit, definition or tool version closes the prior fact and links the new one to it.
    const from = [...renamed].find(([, to]) => to === e.key)?.[0] ?? null
    const supersedes = e.fact && prior?.fact && prior.fact.fact_id !== e.fact.fact_id ? prior.fact.fact_id : null
    if (supersedes && o.format === 'entities') lines.push(JSON.stringify({ record: 'closed', key: e.key, fact_id: supersedes, valid_to: now.stamp.commit_time, superseded_by: e.fact!.fact_id, repository: rname, snapshot: now.stamp.snapshot }))
    const validity = e.fact ? { valid_from: now.stamp.commit_time, valid_to: null, supersedes } : {}
    lines.push(JSON.stringify(o.format === 'utopia' ? utopia(e, rname, now.stamp, false, supersedes, from) : { record: 'entity', ...e, ...validity, renamed_from: from, repository: rname, snapshot: now.stamp.snapshot, commit: now.stamp.commit, commit_time: now.stamp.commit_time, digest: digest(e) }))
  }
  for (const e of sorted(before ?? new Map())) {
    if (now.entities.has(e.key)) continue
    removals++
    lines.push(JSON.stringify(o.format === 'utopia' ? utopia(e, rname, now.stamp, true) : { record: 'removed', key: e.key, kind: e.kind, renamed_to: renamed.get(e.key) ?? null, repository: rname, snapshot: now.stamp.snapshot, commit: now.stamp.commit, commit_time: now.stamp.commit_time }))
  }
  // Utopia has no header, so what was withheld travels as a statement of the repository.
  if (o.format === 'utopia' && Object.keys(withheld.kinds).length) {
    const key = `withheld:${rname}`, qualifiers = { snapshot: now.stamp.snapshot, ...(now.stamp.commit ? { commit: now.stamp.commit } : {}) }
    lines.push(JSON.stringify({ external_id: key, ...(now.stamp.commit_time ? { doc_time: now.stamp.commit_time } : {}), e: [[`repository:${rname}`, 'repository', true]], s: [[null, `repository:${rname}`, 'withheld', null, JSON.stringify({ kinds: withheld.kinds, repositories: [...withheld.repositories].sort() }), qualifiers, null, null]], n: [] }))
  }
  // Claim the destination only once the file is complete; never replace another export.
  const stage = fs.mkdtempSync(path.join(path.dirname(path.resolve(o.out)), '.proofmesh-export-'))
  try {
    fs.writeFileSync(path.join(stage, 'f'), lines.join('\n') + '\n', { mode: 0o600 })
    fs.linkSync(path.join(stage, 'f'), o.out)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
  return { upserts, removals, withheld: Object.values(withheld.kinds).reduce((a, b) => a + b, 0) }
}
