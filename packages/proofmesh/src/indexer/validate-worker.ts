// Runs one whole-file check of a staging snapshot on its own thread (see startChecks in validate.ts); the answer is the failure, or null when it passes.
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { linkCheck, pageCheck, rowLinkCheck } from './validate-checks.js'

const { file, check } = workerData as { file: string; check: 'pages' | 'links' | 'rows' }
// Writable on purpose: a read-only connection skips CHECK constraints in quick_check. It writes nothing, and WAL lets it read beside the writer.
const db = new Database(file)
// The checks read each page once, so a small cache keeps the host's peak memory where it was.
db.pragma('cache_size = -2048')
let failure: string | undefined, error: string | undefined
try { failure = check === 'pages' ? pageCheck(db) : check === 'links' ? linkCheck(db) : rowLinkCheck(db) } catch (e) { error = String(e) } finally { db.close() }
parentPort!.postMessage({ failure: failure ?? null, error })
