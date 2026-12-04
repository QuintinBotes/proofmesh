import path from 'node:path'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { readSql } from '../src/core/schemas.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { tmpDir } from './helpers.js'

// FR10730 to FR10731 (#625): a patch's row-link check runs on the validation thread; FR10731 is the entries in policy/traceability.json and the CHANGELOG line.
describe('#625 a patched copy checks its row links on a thread', () => {
  const worker = path.join(import.meta.dirname, '..', 'dist', 'validate-worker.mjs')
  /** A staging-shaped file with one file row and one assertion from it, whose target symbol is missing when `dangling`. */
  function staging(dangling: boolean): string {
    const file = path.join(tmpDir(), 'staging.db')
    const db = new Database(file)
    db.pragma('journal_mode = WAL')
    db.exec(readSql(`snapshot-format/${FORMAT_VERSION}.sql`))
    db.exec("insert into file (id, path, content_hash, size, language, disposition, disposition_detail, capabilities) values ('f', 'a.ts', 'h', 1, 'typescript', 'indexed', null, '{}')")
    if (dangling) db.exec("insert into assertion (id, type, origin, resolution, source_kind, source_id, target_kind, target_id, reason, detail, adapter, adapter_version, analysis_mode) values ('a', 'imports', 'syntax', 'resolved', 'file', 'f', 'symbol', 'missing', null, null, 'x', '1', 'no_execution')")
    db.close()
    return file
  }
  const onThread = (file: string) => new Promise<{ failure: string | null; error?: string }>((resolve, reject) => {
    const w = new Worker(worker, { workerData: { file, check: 'rows' } })
    w.once('message', resolve)
    w.once('error', reject)
  })

  it('FR10730 the thread passes sound row links and names an assertion that names a missing symbol, beside an open writer', async () => {
    for (const dangling of [false, true]) {
      const file = staging(dangling)
      const writer = new Database(file)
      try {
        const answer = await onThread(file)
        expect(answer.error).toBeUndefined()
        expect(answer.failure).toBe(dangling ? 'assertion references' : null)
      } finally { writer.close() }
    }
  })
})
