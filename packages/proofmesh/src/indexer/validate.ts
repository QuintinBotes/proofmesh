import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import { log } from '../core/log.js'
import type { EvidenceStore } from '../evidence/store.js'
import { patchedRowLinks, patchedViolation, type PatchedHints } from './patch-validate.js'
import { linkCheck, pageCheck, rowLinkCheck } from './validate-checks.js'

const WORKER = fileURLToPath(new URL('./validate-worker.mjs', import.meta.url))
const fail = (what: string): never => { throw new ProofmeshError('INTERNAL_ERROR', `snapshot validation failed: ${what}`) }

/** A whole check on another thread: resolves to its failure, undefined when it passes. A thread that cannot run it leaves the check to the caller's thread. */
function onThread(file: string, check: 'pages' | 'links' | 'rows' | 'analyze' | 'checkpoint', inPlace: () => string | undefined, sql?: string[]): { done: Promise<string | undefined>; worker: Worker } {
  const worker = new Worker(WORKER, { workerData: { file, check, sql } })
  const done = new Promise<string | undefined>((resolve, reject) => {
    let answered = false
    const again = (why: string) => {
      answered = true
      log('warning', 'validation thread failed; checking in place', { check, error: why })
      try { resolve(inPlace()) } catch (e) { reject(e) }
    }
    worker.once('message', (m: { failure: string | null; error?: string }) => { if (m.error) again(m.error); else { answered = true; resolve(m.failure ?? undefined) } })
    worker.once('error', (e) => again(String(e)))
    // The answer is posted after the thread's connection is closed, and the seal needs the file to itself, so the thread's exit is waited for too.
    worker.once('exit', () => { if (!answered) again('exited without an answer') })
  })
  return { done: done.then(async (r) => { await new Promise<void>((res) => (worker.threadId < 0 ? res() : worker.once('exit', () => res()))); return r }), worker }
}

export type Validation = {
  /** Resolves once every check has passed, and rejects with the first that failed. No other thread reads the file afterwards. */
  finish: () => Promise<void>
  /** Ends the checks still running, when the index fails first. */
  stop: () => void
}

/**
 * The publication contract: every check must pass before a snapshot can be sealed. The cheap checks run here, now. The two that read every
 * row (the file's page structure and CHECK constraints, and the links between tables) run on two threads beside the stages that follow, which
 * write no table they read, and the caller waits for them with finish() before the seal (#624).
 *
 * A patched copy checks the rows written since it was copied (see patchedViolation): the rest is a sealed snapshot's own, which passed everything
 * when it was sealed, and the page structure of the copy is that file's, so quick_check's read of every page is left out too. Its row links
 * are checked from the rows it changed (patchedRowLinks); where they cannot be, rowLinkCheck reads whole tables on a thread as the whole checks do.
 */
export function startValidation(db: Database.Database, store: EvidenceStore, patched = false, hints?: PatchedHints): Validation {
  const none: Validation = { finish: async () => {}, stop: () => {} }
  if ((db.prepare("select count(*) n from file where disposition = 'pending'").get() as { n: number }).n) fail('files still pending')
  if (patched && db.pragma('ignore_check_constraints', { simple: true })) fail('check constraints ignored while writing')
  let narrow: string | undefined | null = null
  // A check that cannot run is the whole check, never a skipped one.
  if (patched) try { narrow = patchedViolation(db, store, hints) } catch (e) { log('warning', 'patched validation fell back to the whole check', { error: String(e) }) }
  if (narrow) fail(narrow)
  if (narrow !== null) {
    // A patch checks the row links of the assertions it wrote or left naming a removed row (FR11702); where it cannot, it reads whole tables on a thread beside the stages that follow (#625).
    let links: string | undefined | null = null
    try { links = patchedRowLinks(db) } catch (e) { log('warning', 'patched row links fell back to the whole check', { error: String(e) }) }
    if (links) fail(links)
    if (links === undefined) { log('debug', 'snapshot validated', { narrow: true }); return none }
    if (!fs.existsSync(WORKER)) {
      const bad = rowLinkCheck(db)
      if (bad) fail(bad)
      log('debug', 'snapshot validated', { narrow: true })
      return none
    }
    const rows = onThread(db.name, 'rows', () => rowLinkCheck(db))
    rows.done.catch(() => {})
    return {
      finish: async () => {
        const bad = await rows.done
        if (bad) fail(bad)
        log('debug', 'snapshot validated', { narrow: true })
      },
      stop: () => { void rows.worker.terminate() },
    }
  }
  // A whole build wrote its rows unchecked, and quick_check skips the CHECK constraints while they are ignored.
  db.pragma('ignore_check_constraints = OFF')
  // Where there is no thread file (a test of the source tree) the checks run here and now, in the same order.
  if (!fs.existsSync(WORKER)) {
    const bad = pageCheck(db) ?? linkCheck(db)
    if (bad) fail(bad)
    objectsCheck(db, store)
    log('debug', 'snapshot validated', { narrow: false })
    return none
  }
  const pages = onThread(db.name, 'pages', () => pageCheck(db)), links = onThread(db.name, 'links', () => linkCheck(db))
  // A rejected promise nobody awaits yet is not an unhandled one.
  pages.done.catch(() => {}); links.done.catch(() => {})
  let objects: unknown
  try { objectsCheck(db, store) } catch (e) { objects = e }
  return {
    finish: async () => {
      const [pageFailure, linkFailure] = await Promise.all([pages.done, links.done])
      // The first failure in the order the checks run in a single thread.
      if (pageFailure) fail(pageFailure)
      if (linkFailure === 'foreign_key_check') fail(linkFailure)
      if (objects) throw objects
      if (linkFailure) fail(linkFailure)
      log('debug', 'snapshot validated', { narrow: false })
    },
    stop: () => { void pages.worker.terminate(); void links.worker.terminate() },
  }
}

/** Every evidence row ends inside its object. */
function objectsCheck(db: Database.Database, store: EvidenceStore): void {
  for (const ev of db.prepare('select distinct object_hash, max(end_byte) end_byte from evidence group by object_hash').iterate() as Iterable<{ object_hash: string; end_byte: number }>) {
    const size = store.size(ev.object_hash)
    if (size === undefined || ev.end_byte > size) fail(`evidence object ${ev.object_hash} missing or too short`)
  }
}

/**
 * Runs `sql` (ANALYZE statements) on another thread, so the planner statistics are worked out beside the stages that follow (#625). The caller
 * writes nothing to the file until the promise settles; where there is no thread file, or the thread fails, they run on `db`.
 */
export function analyseOnThread(db: Database.Database, sql: string[]): Promise<void> {
  const inPlace = () => { for (const s of sql) db.exec(s); return undefined }
  if (!fs.existsSync(WORKER)) { inPlace(); return Promise.resolve() }
  return onThread(db.name, 'analyze', inPlace, sql).done.then(() => {})
}

/**
 * Copies the pages a patch has committed so far from the write-ahead log into the file, on another thread, while the stages after it go on:
 * a patched copy's own connections leave the log alone (cloneStagingStore), so the seal's checkpoint has only what was written since (#625).
 * Never needed for the snapshot's content, so without a thread file, or when the thread fails, nothing is copied and the seal copies it all.
 */
export function checkpointOnThread(file: string): { done: Promise<void>; stop: () => void } {
  if (!fs.existsSync(WORKER)) return { done: Promise.resolve(), stop: () => {} }
  const { done, worker } = onThread(file, 'checkpoint', () => undefined)
  return { done: done.then(() => {}, () => {}), stop: () => { void worker.terminate() } }
}
