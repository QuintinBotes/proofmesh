import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { readSql } from '../src/core/schemas.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { tmpDir } from './helpers.js'

// #625 (FR11177, FR11178): a patch works out the planner statistics on a thread of its own, beside the stages that follow.
const WORKER = fileURLToPath(new URL('../dist/validate-worker.mjs', import.meta.url))

describe('#625 the planner statistics are worked out on their own thread', () => {
  it('FR11177 FR11178 the built thread runs the ANALYZE statements on the staging file while the indexer keeps its connection open, to the statistics an ANALYZE in place writes', async () => {
    const file = path.join(tmpDir(), 'staging.db')
    const writer = new Database(file)
    writer.pragma('journal_mode = WAL')
    writer.exec(readSql(`snapshot-format/${FORMAT_VERSION}.sql`))
    const put = writer.prepare("insert into file (id, path, content_hash, size, language, disposition, disposition_detail, capabilities) values (?, ?, 'h', 1, ?, 'indexed', null, '{}')")
    writer.transaction(() => { for (let i = 0; i < 300; i++) put.run(`f${i}`, `src/${i % 7}/f${i}.ts`, i % 3 ? 'typescript' : 'python') })()
    const copy = path.join(path.dirname(file), 'copy.db')
    writer.pragma('wal_checkpoint(TRUNCATE)')
    fs.copyFileSync(file, copy)
    const stats = (db: Database.Database) => db.prepare('select tbl, idx, stat from sqlite_stat1 order by tbl, idx').all()
    try {
      const answer = await new Promise<{ failure: string | null; error?: string }>((resolve, reject) => {
        const w = new Worker(WORKER, { workerData: { file, check: 'analyze', sql: ['ANALYZE main."file"', 'ANALYZE main."evidence"'] } })
        w.once('message', resolve)
        w.once('error', reject)
      })
      expect(answer).toEqual({ failure: null })
      const inPlace = new Database(copy)
      try {
        for (const t of ['file', 'evidence']) inPlace.exec(`ANALYZE main."${t}"`)
        expect(stats(writer).length).toBeGreaterThan(0)
        expect(stats(writer)).toEqual(stats(inPlace))
      } finally { inPlace.close() }
    } finally { writer.close() }
  })
})
