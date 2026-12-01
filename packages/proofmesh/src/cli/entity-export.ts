import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import { canonicalJson, sha256 } from '../core/hash.js'
import { openLinkFile } from '../links/index.js'
import { Catalog, type RepositoryRow, type SnapshotRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { terrainArea } from '../query/galaxy.js'

// An incremental feed of top-level entities for an organisational knowledge graph (#587). Keys are
// `<kind>:<repository name>:<name>` and do not change between snapshots; nothing is sent anywhere.
export type Entity = { key: string; kind: string; name: string; path: string | null; sites: number | null; from: string | null; to: string | null; rule: string | null; type: string | null; confidence: number | null }
type Stamp = { snapshot: string; commit: string | null; commit_time: string | null; link_file: string | null }
const KINDS = ['endpoint', 'channel', 'table', 'env_var', 'workload']
const blank = { path: null, sites: null, from: null, to: null, rule: null, type: null, confidence: null }

function snapshotEntities(db: Database.Database, repo: string): Map<string, Entity> {
  const out = new Map<string, Entity>()
  const add = (e: Partial<Entity> & Pick<Entity, 'key' | 'kind' | 'name'>) => out.set(e.key, { ...blank, ...e })
  add({ key: `repository:${repo}`, kind: 'repository', name: repo })
  const areas = new Set((db.prepare("select path from file where disposition = 'indexed'").pluck().all() as string[]).map(terrainArea))
  for (const a of areas) add({ key: `area:${repo}:${a}`, kind: 'area', name: a })
  const sql = `select s.kind, s.qualified_name as name, min(f.path) as path, count(*) as sites from symbol s join file f on f.id = s.file_id
    where s.kind in (${KINDS.map(() => '?').join(',')}) group by s.kind, s.qualified_name`
  for (const r of db.prepare(sql).all(...KINDS) as Array<{ kind: string; name: string; path: string; sites: number }>) add({ key: `${r.kind}:${repo}:${r.name}`, kind: r.kind, name: r.name, path: r.path, sites: r.sites })
  return out
}

function linkEntities(catalog: Catalog, linkFileId: string, repo: RepositoryRow): Map<string, Entity> {
  const record = catalog.linkFile(linkFileId)
  if (!record) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `link file ${linkFileId} is not in the catalog`)
  const links = openLinkFile(catalog, record)
  const members = new Map<string, { db: Database.Database; name: string }>()
  try {
    for (const m of links.prepare('select repository_id, snapshot_id, name from member').all() as Array<{ repository_id: string; snapshot_id: string; name: string }>) {
      const snapshot = catalog.snapshot(m.snapshot_id)
      if (!snapshot) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `member snapshot ${m.snapshot_id} of link file ${linkFileId} is not in the catalog`)
      members.set(m.repository_id, { db: openSnapshot(catalog, snapshot), name: m.name })
    }
    const keyOf = (repoId: string, symbolId: string) => {
      const m = members.get(repoId), s = m?.db.prepare('select kind, qualified_name as name from symbol where id = ?').get(symbolId) as { kind: string; name: string } | undefined
      return s ? `${s.kind}:${m!.name}:${s.name}` : null
    }
    const out = new Map<string, Entity>()
    for (const l of links.prepare("select * from link where resolution = 'resolved' and (source_repository_id = ? or target_repository_id = ?)").all(repo.id, repo.id) as Array<{ type: string; rule: string; source_repository_id: string; source_symbol_id: string; target_repository_id: string; target_symbol_id: string; confidence: number }>) {
      const from = keyOf(l.source_repository_id, l.source_symbol_id), to = keyOf(l.target_repository_id, l.target_symbol_id)
      if (!from || !to) continue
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

const digest = (e: Entity) => sha256(canonicalJson(e))

function gather(catalog: Catalog, repo: RepositoryRow, snapshot: SnapshotRow, linkFile: string | null) {
  const db = openSnapshot(catalog, snapshot)
  try {
    const entities = snapshotEntities(db, repo.name)
    if (linkFile) for (const [k, v] of linkEntities(catalog, linkFile, repo)) entities.set(k, v)
    const git = db.prepare("select value from meta where key = 'git'").pluck().get() as string | undefined
    const commit: string | null = JSON.parse(git ?? '{}').commit ?? null
    return { entities, stamp: { snapshot: snapshot.id, commit, commit_time: commitTime(repo.root, commit), link_file: linkFile } as Stamp }
  } finally { db.close() }
}

const PHRASE: Record<string, string> = { calls_endpoint: 'calls', messages: 'messages' }

// Utopia's open extraction contract for a `statements` source (docs/decisions/0054 in deeplethe/utopia): one POST body per line,
// `e` things as [name, kind, named], `s` statements as [quote, subject, phrase, object, value, qualifiers, when, ended].
function utopia(e: Entity, repo: string, stamp: Stamp, removed: boolean) {
  const body = { external_id: e.key, ...(stamp.commit_time ? { doc_time: stamp.commit_time } : {}) }
  if (removed) return { ...body, deleted: true, e: [], s: [], n: [] }
  const quals = { snapshot: stamp.snapshot, ...(stamp.commit ? { commit: stamp.commit } : {}), ...(e.path ? { path: e.path } : {}), ...(e.rule ? { rule: e.rule } : {}), ...(e.confidence != null ? { confidence: String(e.confidence) } : {}) }
  if (e.kind === 'link') return { ...body, e: [[e.from, e.from!.split(':')[0], true], [e.to, e.to!.split(':')[0], true]], s: [[null, e.from, PHRASE[e.type!] ?? e.type!.replaceAll('_', ' '), e.to, null, quals, null, null]], n: [] }
  if (e.kind === 'repository') return { ...body, e: [[e.key, 'repository', true]], s: [[null, e.key, 'has commit', null, stamp.commit ?? '', quals, null, null]], n: [] }
  return { ...body, e: [[e.key, e.kind, true], [`repository:${repo}`, 'repository', true]], s: [[null, e.key, 'belongs to', `repository:${repo}`, null, quals, null, null]], n: [] }
}

export function exportEntities(catalog: Catalog, repo: RepositoryRow, snapshot: SnapshotRow, o: { format: string; out: string; workspace?: string; since?: string }) {
  let linkFile: string | null = null
  if (o.workspace) {
    const ws = catalog.workspace(o.workspace)
    if (!ws.members.includes(repo.id)) throw new ProofmeshError('INVALID_ARGUMENT', `${repo.name} is not a member of workspace ${o.workspace}`)
    linkFile = catalog.latestLinkFile(ws.name)?.id ?? null
    if (!linkFile) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `no link file for workspace ${ws.name}; run "proofmesh workspace link ${ws.name}" first`)
  }
  const now = gather(catalog, repo, snapshot, linkFile)
  let before: Map<string, Entity> | null = null
  let sinceStamp: { snapshot: string; link_file: string | null } | null = null
  if (o.since) {
    // --since names an earlier export (its header says which snapshot and link file it was cut from) or a snapshot id.
    let base = { snapshot: o.since, link_file: null as string | null }
    if (fs.existsSync(o.since)) {
      let head: Record<string, unknown> = {}
      try { head = JSON.parse(fs.readFileSync(o.since, 'utf8').split('\n', 1)[0]!) } catch { /* rejected below */ }
      if (head.record !== 'header' || head.format !== 'proofmesh.entities') throw new ProofmeshError('INVALID_ARGUMENT', '--since must be an entities export (a utopia export has no header; name a snapshot id instead)')
      if (head.repository !== repo.name) throw new ProofmeshError('INVALID_ARGUMENT', `--since was exported from ${String(head.repository)}, not ${repo.name}`)
      base = { snapshot: String(head.snapshot), link_file: (head.link_file as string | null) ?? null }
    }
    const old = catalog.snapshot(base.snapshot)
    if (!old || old.repository_id !== repo.id) throw new ProofmeshError('NOT_FOUND', `snapshot ${base.snapshot} is not a retained snapshot of ${repo.name}; export in full instead`)
    // A link file that is gone or was not exported is compared as empty: its links are sent again, none removed.
    const baseLinks = linkFile && base.link_file && catalog.linkFile(base.link_file) ? base.link_file : null
    before = gather(catalog, repo, old, baseLinks).entities
    sinceStamp = { snapshot: old.id, link_file: baseLinks }
  }
  const lines: string[] = []
  if (o.format === 'entities') lines.push(JSON.stringify({ record: 'header', format: 'proofmesh.entities', version: 1, repository: repo.name, workspace: o.workspace ?? null, ...now.stamp, since: sinceStamp, full: !before }))
  const sorted = (m: Map<string, Entity>) => [...m.values()].sort((a, b) => (a.key < b.key ? -1 : 1))
  let upserts = 0, removals = 0
  for (const e of sorted(now.entities)) {
    const prior = before?.get(e.key)
    if (prior && digest(prior) === digest(e)) continue
    upserts++
    lines.push(JSON.stringify(o.format === 'utopia' ? utopia(e, repo.name, now.stamp, false) : { record: 'entity', ...e, repository: repo.name, snapshot: now.stamp.snapshot, commit: now.stamp.commit, commit_time: now.stamp.commit_time, digest: digest(e) }))
  }
  for (const e of sorted(before ?? new Map())) {
    if (now.entities.has(e.key)) continue
    removals++
    lines.push(JSON.stringify(o.format === 'utopia' ? utopia(e, repo.name, now.stamp, true) : { record: 'removed', key: e.key, kind: e.kind, repository: repo.name, snapshot: now.stamp.snapshot, commit: now.stamp.commit, commit_time: now.stamp.commit_time }))
  }
  // Claim the destination only once the file is complete; never replace another export.
  const stage = fs.mkdtempSync(path.join(path.dirname(path.resolve(o.out)), '.proofmesh-export-'))
  try {
    fs.writeFileSync(path.join(stage, 'f'), lines.join('\n') + '\n', { mode: 0o600 })
    fs.linkSync(path.join(stage, 'f'), o.out)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
  return { upserts, removals }
}
