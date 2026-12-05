// Runs one whole-file check of a staging snapshot, or its ANALYZE statements, on its own thread (see startChecks in validate.ts); the answer is the failure, or null when it passes.
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { linkCheck, pageCheck, rowLinkCheck } from './validate-checks.js'

const { file, check, sql } = workerData as { file: string; check: 'pages' | 'links' | 'rows' | 'analyze'; sql?: string[] }
// Writable on purpose: a read-only connection skips CHECK constraints in quick_check. Only ANALYZE writes, while the indexer writes nothing; WAL lets the checks read beside the writer.
const db = new Database(file)
// The checks read each page once, so a small cache keeps the host's peak memory where it was.
db.pragma('cache_size = -2048')
let failure: string | undefined, error: string | undefined
try {
  // ANALYZE writes the statistics, each statement committed as the indexing connection would (synchronous NORMAL).
  if (check === 'analyze') { db.pragma('synchronous = NORMAL'); for (const s of sql!) db.exec(s) }
  else failure = check === 'pages' ? pageCheck(db) : check === 'links' ? linkCheck(db) : rowLinkCheck(db)
} catch (e) { error = String(e) } finally { db.close() }
parentPort!.postMessage({ failure: failure ?? null, error })
