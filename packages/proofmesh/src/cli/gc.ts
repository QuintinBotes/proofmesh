// Retention and garbage collection (FR051): retire published snapshots beyond the newest N per repository, except the current one,
// pinned ones and members of a recorded link file; then delete evidence objects no remaining snapshot references. Never while an
// index lease is live. Query records and session trails older than --records-days go too (#114).
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import { Catalog } from '../meshstore/catalog.js'
import { takeGcLock } from '../meshstore/index-lock.js'
import { pruneCache, sealedPath, snapshotFile } from '../meshstore/snapshot.js'
import { deltaPath, hasDependents, retireDelta } from '../meshstore/delta.js'
import { replayFacts } from '../indexer/fact-cache.js'
import { EvidenceStore } from '../evidence/store.js'

export type GcPlan = { retire: Array<{ id: string; repository_id: string; published_at: string | null }>; keep: number; objects: string[] }

export function plan(catalog: Catalog, keep: number): GcPlan {
  const holder = catalog.leaseHolder()
  if (holder) throw new ProofmeshError('INVALID_ARGUMENT', `an index job (${holder.owner}) holds an index lock since ${holder.started_at}; run gc when it is done`)
  const protectedIds = new Set([...catalog.currentSnapshotIds(), ...catalog.linkedSnapshotIds()])
  const retire: GcPlan['retire'] = []
  for (const repo of catalog.repositories()) {
    // The newest N count the current one; beyond them, only pinned and linked snapshots stay.
    for (const s of catalog.publishedSnapshots(repo.id).slice(keep).filter((s) => !protectedIds.has(s.id) && !s.pinned)) retire.push({ id: s.id, repository_id: repo.id, published_at: s.published_at })
  }
  const retiring = new Set(retire.map((r) => r.id))
  const referenced = new Set<string>()
  for (const repo of catalog.repositories()) {
    for (const s of catalog.publishedSnapshots(repo.id)) {
      if (retiring.has(s.id)) continue
      if (!fs.existsSync(sealedPath(catalog.dataDir, s.id)) && !fs.existsSync(deltaPath(catalog.dataDir, s.id))) continue
      const db = new Database(snapshotFile(catalog, s), { readonly: true })
      try {
        for (const r of db.prepare('select distinct object_hash h from evidence union select distinct content_hash h from file where content_hash is not null').all() as Array<{ h: string }>) referenced.add(r.h)
        for (const entry of replayFacts(db)) referenced.add(entry.object)
        // A doc's text is kept with the snapshot that read it for mentions (FR826), whether or not it named any code.
        const docs = db.prepare("select value from meta where key = 'doc_links'").get() as { value: string } | undefined
        for (const h of Object.values(docs ? (JSON.parse(docs.value) as { docs: Record<string, string> }).docs : {})) referenced.add(h)
      } finally {
        db.close()
      }
    }
  }
  const objects: string[] = []
  const root = path.join(catalog.dataDir, 'objects', 'sha256')
  if (fs.existsSync(root)) for (const a of fs.readdirSync(root)) for (const b of fs.readdirSync(path.join(root, a))) for (const h of fs.readdirSync(path.join(root, a, b))) if (!referenced.has(h)) objects.push(h)
  return { retire, keep, objects: objects.sort() }
}

/** Retires and deletes what the plan names; returns the number of cache files removed. */
export function apply(catalog: Catalog, p: GcPlan): number {
  const store = new EvidenceStore(catalog.dataDir)
  for (const s of p.retire) {
    // A whole file that a delta rebuilds from stays: the snapshot is retired from the catalog only once nothing needs the file.
    if (fs.existsSync(sealedPath(catalog.dataDir, s.id)) && hasDependents(catalog.dataDir, s.id)) continue
    catalog.retire(s.id)
    fs.rmSync(sealedPath(catalog.dataDir, s.id), { force: true })
    retireDelta(catalog.dataDir, s.id)
  }
  for (const h of p.objects) fs.rmSync(store.objectPath(h), { force: true })
  // What the cache derived from a retired snapshot goes with it (FR4403).
  return pruneCache(catalog.dataDir, new Set(catalog.repositories().flatMap((r) => catalog.publishedSnapshots(r.id).map((s) => s.id))))
}

export function runGc(dataDir: string, rest: string[], take: (args: string[], flag: string) => string | undefined, has: (args: string[], flag: string) => boolean): number {
  const opts = [...rest]
  const keep = Number(take(opts, '--keep') ?? 3), days = Number(take(opts, '--records-days') ?? 30), dryRun = has(opts, '--dry-run')
  if (!(keep >= 1)) throw new ProofmeshError('INVALID_ARGUMENT', '--keep takes the number of newest published snapshots to keep per repository, at least 1')
  if (!(days >= 0)) throw new ProofmeshError('INVALID_ARGUMENT', '--records-days takes the number of days query records and session trails are kept, 0 or more')
  // Held until gc ends: an index that starts meanwhile waits for it, so it cannot create evidence gc then deletes.
  const gcLock = takeGcLock(dataDir)
  const catalog = Catalog.open(dataDir)
  try {
    const p = plan(catalog, keep)
    for (const s of p.retire) console.log(`${dryRun ? 'would retire' : 'retire'} ${s.id} (${catalog.repository(s.repository_id).name}, published ${s.published_at})`)
    console.log(`${dryRun ? 'would delete' : 'delete'} ${p.objects.length} unreferenced evidence objects`)
    const pruned = dryRun ? 0 : apply(catalog, p)
    if (!dryRun) console.log(`delete ${pruned} cache files of retired snapshots`)
    // Query records and session trails (#114) share one retention, counted from when they were recorded.
    const before = new Date(Date.now() - days * 86_400_000).toISOString()
    const n = catalog.expireRecords(before, dryRun)
    console.log(`${dryRun ? 'would delete' : 'delete'} ${n.queries} query records and ${n.trail} trail entries recorded more than ${days} days ago, and the subjects of ${n.subjects} queries`)
    console.log(`${dryRun ? 'dry run: ' : ''}keeping the newest ${keep} published snapshots per repository, plus current, pinned and linked ones`)
    return 0
  } finally {
    catalog.close()
    gcLock.release()
  }
}
