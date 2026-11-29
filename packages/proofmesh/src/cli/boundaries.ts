import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import { noSnapshot, type Catalog, type RepositoryRow, type SnapshotRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { EvidenceStore } from '../evidence/store.js'
import { gitInfo } from '../indexer/discovery.js'
import { boundaryAreas, noRules, parsePolicy, policyFile, readPolicyFile } from '../query/boundary-policy.js'
import { checkBoundaries, violationText, type Violation } from '../query/boundaries.js'
import { touched, diffLines } from '../query/completeness.js'
import { treeFreshness } from '../query/tools.js'

const usage = 'proofmesh check <repository> [--since BASE] [--observed-only] [--json] [--baseline FILE | --write-baseline FILE]'
function invalid(msg: string): never { throw new ProofmeshError('INVALID_ARGUMENT', msg) }

export function registerBoundaries(catalog: Catalog, args: string[]) {
  const [repository, file] = args
  if (!repository || args.length > 2) invalid('usage: proofmesh repo boundaries <repository> [<file> | --clear]')
  const repo = catalog.resolveRepository(repository)
  if (!file) { process.stdout.write(policyFile(catalog, repo)?.document ?? noRules + '\n'); return 0 }
  if (file === '--clear') {
    catalog.db.prepare('delete from boundary_policy where repository_id=?').run(repo.id)
    console.log('Cleared registered boundary rules for ' + repo.name)
    return 0
  }
  const raw = readPolicyFile(path.resolve(file)), policy = parsePolicy(raw), snap = catalog.currentSnapshot(repo.id)
  if (snap) {
    const db = openSnapshot(catalog, snap)
    try { boundaryAreas(policy, db) } finally { db.close() }
  }
  catalog.db.prepare(`insert into boundary_policy(repository_id,source,document) values (?,?,?)
    on conflict(repository_id) do update set source=excluded.source, document=excluded.document`).run(repo.id, raw.source, raw.document)
  console.log('Registered boundary rules for ' + repo.name + ' at ' + policy.hash)
  return 0
}

function changedSince(catalog: Catalog, repo: RepositoryRow, snapshot: SnapshotRow, db: Database.Database, since: string) {
  const base = !since.startsWith('-') && gitInfo(repo.root, since).commit
  if (!base) invalid('Unknown base revision ' + since)
  const git = JSON.parse(String(db.prepare("select value from meta where key='git'").pluck().get() ?? '{}')) as { commit?: string }
  const revision = git.commit && catalog.snapshotOfCommit(repo.id, git.commit)?.id === snapshot.id
  if (!revision && !treeFreshness(db, catalog.dataDir, repo.root, repo.id).current) invalid('The working tree changed since this snapshot. Index it again or select a commit snapshot before using --since.')
  const diff = diffLines(repo.root, base, revision ? git.commit! : null)
  const store = new EvidenceStore(catalog.dataDir)
  const hash = db.prepare('select content_hash from file where path=?').pluck()
  const ranges = new Map(diff.head)
  for (const [file, gaps] of diff.gaps) ranges.set(file, [...(ranges.get(file) ?? []), ...gaps])
  const changed = touched(db, ranges, file => { const h = hash.get(file) as string | null; return h ? store.read(h)?.toString('utf8') : undefined })
  const ids = new Set(changed.map(s => s.id))
  const spans = new Map(diff.head)
  for (const s of changed) if (s.kind !== 'module') spans.set(s.path, [...(spans.get(s.path) ?? []), [s.start_line, s.end_line]])
  return (id: string, file: string, line: number) => ids.has(id) || !!spans.get(file)?.some(([start, end]) => start <= line && line <= end)
}

type Entry = { rule: string; from: string; to: string; type: string }
const entry = (v: Violation): Entry => ({ rule: v.rule, from: v.from.key, to: v.to.key, type: v.type })
const key = (e: Entry) => JSON.stringify([e.rule, e.from, e.to, e.type])
function readBaseline(file: string): Entry[] {
  const b = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (b?.schema_version !== '0.1' || !Array.isArray(b.entries) || !b.entries.every((e: Entry) => e && ['rule','from','to','type'].every(k => typeof e[k as keyof Entry] === 'string'))) invalid('Invalid architecture baseline ' + file)
  return b.entries
}
function writeBaseline(file: string, values: Entry[]) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, JSON.stringify({ schema_version: '0.1', entries: values }, null, 2) + '\n', { flag: 'wx' })
    fs.renameSync(temp, file)
  } finally { fs.rmSync(temp, { force: true }) }
}

export function runBoundaryCheck(catalog: Catalog, args: string[]) {
  const [repository, ...flags] = args
  if (!repository) invalid(usage)
  const repo = catalog.resolveRepository(repository), opts = new Map<string, string>()
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!
    if (opts.has(flag)) invalid(usage)
    if (flag === '--json' || flag === '--observed-only') opts.set(flag, '')
    else if (['--since','--baseline','--write-baseline'].includes(flag) && flags[i+1] && !flags[i+1]!.startsWith('--')) opts.set(flag, flags[++i]!)
    else invalid(usage)
  }
  if (opts.has('--write-baseline') && (opts.has('--baseline') || opts.has('--since'))) invalid(usage)
  const raw = policyFile(catalog, repo)
  if (!raw) invalid(noRules)
  const policy = parsePolicy(raw), snapshot = catalog.currentSnapshot(repo.id)
  if (!snapshot) throw noSnapshot(catalog, repo.id)
  const db = openSnapshot(catalog, snapshot)
  try {
    const changed = opts.has('--since') ? changedSince(catalog, repo, snapshot, db, opts.get('--since')!) : undefined
    const result = checkBoundaries(db, policy, { observedOnly: opts.has('--observed-only'), changed })
    const current = new Map(result.violations.map(v => { const e = entry(v); return [key(e), e] }))
    const baseline = opts.has('--baseline') ? readBaseline(opts.get('--baseline')!) : []
    const known = new Set(baseline.map(key))
    const violations = result.violations.filter(v => !known.has(key(entry(v))))
    const fixed = baseline.length && (changed || opts.has('--observed-only')) ? new Set(checkBoundaries(db, policy).violations.map(v => key(entry(v)))) : current
    const resolved = baseline.filter(e => !fixed.has(key(e)))
    if (opts.has('--write-baseline')) writeBaseline(opts.get('--write-baseline')!, [...current.values()])
    if (opts.has('--json')) console.log(JSON.stringify({ ...result, snapshot_id: snapshot.id, violations, fixed: resolved, total: violations.length }))
    else {
      for (const v of violations) console.log(violationText(v))
      for (const e of resolved) console.log('fixed ' + JSON.stringify(e))
      if (result.inferred_omitted) console.log(result.inferred_omitted + ' inferred violations omitted')
      console.log(violations.length + ' violations; rules ' + policy.hash)
    }
    return opts.has('--write-baseline') || !violations.length ? 0 : 1
  } finally { db.close() }
}
