import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { EvidenceStore } from '../src/evidence/store.js'
import { patchedViolation } from '../src/indexer/patch-validate.js'
import { trackChanges } from '../src/meshstore/delta.js'
import { createStagingStore } from '../src/meshstore/snapshot.js'
import { tmpDir } from './helpers.js'

// FR5800 FR5803 (#625): a patched snapshot's validation reads the rows written since the copy, not every row, and still finds what a whole check finds.
const store = { size: () => 50 } as unknown as EvidenceStore
const FILE = "insert into file (id, path, content_hash, size, language, disposition, capabilities) values (?, ?, 'h', 1, 'typescript', 'indexed', '{}')"
const EVIDENCE = "insert into evidence (id, file_id, object_hash, start_byte, end_byte, start_line, end_line, source_kind, extractor, extractor_version, analysis_mode) values (?, ?, 'o', 0, ?, 1, 1, 'declaration', 'x', '1', 'no_execution')"
/** A copy that holds a file and its evidence, then tracks writes as a patch does. */
const copy = () => {
  const db: Database.Database = createStagingStore(path.join(tmpDir('pm-pv-'), 's', 'staging.db'))
  db.prepare(FILE).run('f1', 'a.ts')
  db.prepare(EVIDENCE).run('e1', 'f1', 99)
  trackChanges(db)
  return db
}

describe('FR5800 a patched snapshot is validated from the rows it wrote', () => {
  it('passes a copy nothing was written to, even where an untouched row would fail a whole check (that row is a sealed snapshot\'s)', () => {
    const db = copy()
    expect(patchedViolation(db, store)).toBeUndefined()
    db.close()
  })

  it('finds a changed row with no parent, a removed parent a row still names, and a changed row that ends past its object', () => {
    let db = copy()
    db.prepare(EVIDENCE).run('e2', 'missing', 10)
    expect(patchedViolation(db, store)).toBe('foreign_key_check: evidence row without file')
    db.close()
    db = copy()
    db.prepare("delete from file where id = 'f1'").run()
    expect(patchedViolation(db, store)).toBe('foreign_key_check: evidence names a removed file')
    db.close()
    db = copy()
    db.prepare(EVIDENCE).run('e3', 'f1', 51)
    expect(patchedViolation(db, store)).toMatch(/^evidence object o missing or too short/)
    db.close()
  })

  it('finds a changed assertion whose edge is missing, and an edge no assertion agrees with', () => {
    let db = copy()
    db.prepare("insert into symbol (id, file_id, kind, name, qualified_name, start_byte, end_byte, start_line, end_line, stable_key, evidence_id) values ('s1', 'f1', 'function', 'a', 'a', 0, 5, 1, 1, 'k1', 'e1')").run()
    db.prepare("insert into assertion (id, type, origin, resolution, source_kind, source_id, target_kind, target_id, adapter, adapter_version, analysis_mode) values ('a1', 'calls', 'semantic_resolver', 'resolved', 'symbol', 's1', 'symbol', 's1', 'x', '1', 'no_execution')").run()
    expect(patchedViolation(db, store)).toBe('edge and assertion correspondence')
    db.prepare("insert into edge (src, type, dst, resolution, assertion_id) values ('s1', 'calls', 's1', 'resolved', 'a1')").run()
    expect(patchedViolation(db, store)).toBeUndefined()
    db.prepare("insert into edge (src, type, dst, resolution, assertion_id) values ('s1', 'calls', 's2', 'resolved', 'a1')").run()
    expect(patchedViolation(db, store)).toBe('edge and assertion correspondence')
    db.close()
  })
})
