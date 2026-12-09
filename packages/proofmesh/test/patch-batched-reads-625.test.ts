import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { EvidenceStore } from '../src/evidence/store.js'
import { changedRows } from '../src/indexer/patch.js'
import { patchedViolation } from '../src/indexer/patch-validate.js'
import { trackChanges } from '../src/meshstore/delta.js'
import { cloneStagingStore, createStagingStore } from '../src/meshstore/snapshot.js'
import { tmpDir } from './helpers.js'

// #625: a one-edit patch reads what it changed in one statement per table, reads each removed parent's keys once, and leaves the
// write-ahead log to a thread and the seal (FR12310 to FR12313; FR12314 lists them).
const WORKER = fileURLToPath(new URL('../dist/validate-worker.mjs', import.meta.url))
const store = { size: () => 50 } as unknown as EvidenceStore
const FILE = "insert into file (id, path, content_hash, size, language, disposition, capabilities) values (?, ?, 'h', 1, 'typescript', 'indexed', '{}')"
const EVIDENCE = "insert into evidence (id, file_id, object_hash, start_byte, end_byte, start_line, end_line, source_kind, extractor, extractor_version, analysis_mode) values (?, ?, 'o', 0, ?, 1, 1, 'declaration', 'x', '1', 'no_execution')"
const ASSERTION = "insert into assertion (id, type, origin, resolution, source_kind, source_id, target_kind, target_id, reason, adapter, adapter_version, analysis_mode) values (?, 'calls', 'semantic_resolver', 'unresolved', 'file', 'f1', null, null, 'r', 'x', '1', 'no_execution')"

/** A sealed base with a file, three evidence rows, an assertion citing two of them and a symbol declared at the third, and a copy of it that logs what it writes. */
const based = () => {
  const dir = tmpDir('pm-br-')
  const base = createStagingStore(path.join(dir, 'base', 'staging.db'))
  base.prepare(FILE).run('f1', 'a.ts')
  for (const [id, end] of [['e1', 10], ['e2', 20], ['e3', 30]] as const) base.prepare(EVIDENCE).run(id, 'f1', end)
  base.prepare(ASSERTION).run('a1')
  for (const ev of ['e1', 'e2']) base.prepare('insert into assertion_evidence (assertion_id, evidence_id) values (?, ?)').run('a1', ev)
  base.prepare("insert into symbol (id, file_id, kind, name, qualified_name, start_byte, end_byte, start_line, end_line, stable_key, evidence_id) values ('s1', 'f1', 'function', 'a', 'a', 0, 5, 1, 1, 'k1', 'e3')").run()
  base.pragma('journal_mode = DELETE')
  base.close()
  const sealed = path.join(dir, 'base', 'staging.db')
  const db = cloneStagingStore(sealed, path.join(dir, 'copy', 'staging.db'))
  trackChanges(db)
  return { db, base: new Database(sealed, { readonly: true }) }
}

describe('#625 a patch reads what it changed in one statement per table', () => {
  it('FR12311 FR12314 changedRows pairs each logged key with its row in the base and in the copy, for single and composite keys, as a statement a key did', () => {
    const { db, base } = based()
    try {
      db.prepare("update evidence set end_byte = 15 where id = 'e1'").run()
      db.prepare("update symbol set evidence_id = 'e1' where id = 's1'").run()
      db.prepare("delete from evidence where id = 'e3'").run()
      db.prepare(EVIDENCE).run('e4', 'f1', 40)
      db.prepare("delete from assertion_evidence where evidence_id = 'e2'").run()
      db.prepare('insert into assertion_evidence (assertion_id, evidence_id) values (?, ?)').run('a1', 'e4')
      const byKey = (rows: ReturnType<typeof changedRows>, key: (r: Record<string, unknown>) => string) =>
        Object.fromEntries(rows!.map((r) => [key((r.was ?? r.now)!), [r.was ?? null, r.now ?? null]]))
      const evidence = byKey(changedRows(db, base, 'evidence'), (r) => String(r.id))
      expect(Object.keys(evidence).sort()).toEqual(['e1', 'e3', 'e4'])
      expect(evidence.e1!.map((r) => r?.end_byte)).toEqual([10, 15])
      expect(evidence.e3).toEqual([base.prepare("select * from evidence where id = 'e3'").get(), null])
      expect(evidence.e4).toEqual([null, db.prepare("select * from evidence where id = 'e4'").get()])
      const cites = byKey(changedRows(db, base, 'assertion_evidence'), (r) => `${String(r.assertion_id)}/${String(r.evidence_id)}`)
      expect(cites).toEqual({ 'a1/e2': [{ assertion_id: 'a1', evidence_id: 'e2' }, null], 'a1/e4': [null, { assertion_id: 'a1', evidence_id: 'e4' }] })
      // A table whose keys are not logged has no changed rows to give.
      expect(changedRows(db, base, 'sqlite_stat1')).toBeUndefined()
    } finally { db.close(); base.close() }
  })

  it('FR12310 the keys a patch removed from a parent are read once and found by every child that still names one', () => {
    for (const [remove, child] of [['e1', 'assertion_evidence'], ['e3', 'symbol']] as const) {
      const { db, base } = based()
      try {
        db.prepare("delete from evidence where id = 'e2'").run()
        db.prepare("delete from assertion_evidence where evidence_id = 'e2'").run()
        // Nothing names e2 any more: the removed key is checked against each child and passes.
        expect(patchedViolation(db, store)).toBeUndefined()
        db.prepare('delete from evidence where id = ?').run(remove)
        expect(patchedViolation(db, store)).toBe(`foreign_key_check: ${child} names a removed evidence`)
      } finally { db.close(); base.close() }
    }
  })
})

describe('#625 a patched copy leaves its write-ahead log to a thread and the seal', () => {
  it('FR12312 a patched copy\'s connection does not checkpoint as it commits, and keeps its temporary tables, the key log among them, in memory', () => {
    const { db, base } = based()
    try {
      expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(0)
      // 2 is MEMORY.
      expect(db.pragma('temp_store', { simple: true })).toBe(2)
      expect(db.prepare("select count(*) n from temp.sqlite_master where name = 'changed_key'").pluck().get()).toBe(1)
    } finally { db.close(); base.close() }
  })

  it('FR12313 the built thread copies the committed log into the file while the indexer keeps its connection open', async () => {
    const { db, base } = based()
    base.close()
    try {
      db.transaction(() => { for (let i = 0; i < 2000; i++) db.prepare(EVIDENCE).run(`n${i}`, 'f1', 5 + (i % 40)) })()
      const fileOnly = (file: string) => {
        const copy = path.join(path.dirname(file), `file-only-${Math.random().toString(36).slice(2)}.db`)
        fs.copyFileSync(file, copy)
        const read = new Database(copy)
        try { return (read.prepare('select count(*) n from evidence').get() as { n: number }).n } finally { read.close() }
      }
      // Without a checkpoint the rows are in the log only.
      expect(fileOnly(db.name)).toBe(3)
      const answer = await new Promise<{ failure: string | null; error?: string }>((resolve, reject) => {
        const w = new Worker(WORKER, { workerData: { file: db.name, check: 'checkpoint' } })
        w.once('message', resolve)
        w.once('error', reject)
      })
      expect(answer).toEqual({ failure: null })
      expect(fileOnly(db.name)).toBe(2003)
    } finally { db.close() }
  })
})
