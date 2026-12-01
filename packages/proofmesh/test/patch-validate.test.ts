import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { EvidenceStore } from '../src/evidence/store.js'
import { patchedViolation } from '../src/indexer/patch-validate.js'
import { trackChanges } from '../src/meshstore/delta.js'
import { createStagingStore } from '../src/meshstore/snapshot.js'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// FR5800 FR5801 FR5803 (#625): a patched snapshot's validation reads the rows written since the copy, not every row, and still finds what a whole check finds.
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

describe('FR5801 a patch hands the Observatory layout to a detached process', () => {
  it('warm-terrain builds the Galaxy of a snapshot, and builds nothing when the data directory is gone', () => {
    const d = tmpDir('pm-warm-')
    for (const args of [['init'], ['repo', 'add', fixtureRepo('ts-invoicing')]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const indexed = cli(['--data-dir', d, 'index', fixtureRepo('ts-invoicing')])
    expect(indexed.status, indexed.stderr).toBe(0)
    const cache = path.join(d, 'cache'), galaxies = () => fs.readdirSync(cache).filter((f) => /^galaxy-v\d+-.*\.bin\.gz$/.test(f))
    // A whole build lays the Galaxy out before it returns.
    expect(galaxies()).toHaveLength(1)
    const catalog = new Database(path.join(d, 'catalog.db'), { readonly: true })
    const snapshot = catalog.prepare("select id, repository_id from snapshot where state = 'published'").get() as { id: string; repository_id: string }
    catalog.close()
    for (const f of fs.readdirSync(cache)) if (f.startsWith('galaxy-')) fs.rmSync(path.join(cache, f))
    expect(cli(['--data-dir', d, 'debug', 'warm-terrain', snapshot.repository_id, snapshot.id]).status).toBe(0)
    expect(galaxies()).toHaveLength(1)
    const gone = path.join(tmpDir('pm-warm-gone-'), 'data')
    expect(cli(['--data-dir', gone, 'debug', 'warm-terrain', snapshot.repository_id, snapshot.id]).status).toBe(0)
    expect(fs.existsSync(path.join(gone, 'cache'))).toBe(false)
  }, 120000)
})
