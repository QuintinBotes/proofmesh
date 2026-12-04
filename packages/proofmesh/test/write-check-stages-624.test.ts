import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { linkCheck, pageCheck } from '../src/indexer/validate-checks.js'
import { readSql } from '../src/core/schemas.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { tmpDir } from './helpers.js'

// #624 (FR10123 is the trace of FR10120 to FR10122; FR10121 is traced in write-checks-624.test.ts, which indexes through the built CLI and so the threads):
// the whole-file checks of validation run on their own threads, on writable connections of their own.
describe('#624 the whole-file checks of validation', () => {
  /** A staging-shaped file: the schema, one file, and an evidence row that breaks a CHECK constraint when `bad`. */
  function staging(bad: boolean): string {
    const file = path.join(tmpDir(), 'staging.db')
    const db = new Database(file)
    db.pragma('journal_mode = WAL')
    db.exec(readSql(`snapshot-format/${FORMAT_VERSION}.sql`))
    db.pragma('ignore_check_constraints = ON')
    db.exec("insert into file (id, path, content_hash, size, language, disposition, disposition_detail, capabilities) values ('f', 'a.ts', 'h', 1, 'typescript', 'indexed', null, '{}')")
    db.exec(`insert into evidence (id, file_id, object_hash, start_byte, end_byte, start_line, end_line, source_kind, extractor, extractor_version, analysis_mode) values ('e', 'f', 'h', 5, ${bad ? 2 : 9}, 1, 1, 'declaration', 'x', '1', 'no_execution')`)
    db.close()
    return file
  }

  it('FR10120 FR10122 passes a sound file and names the CHECK constraint a row breaks, on a writable connection beside a writer', () => {
    for (const bad of [false, true]) {
      const file = staging(bad)
      // The writer keeps its connection open, as the host does while the checks run on other threads.
      const writer = new Database(file)
      const reader = new Database(file)
      try {
        const failure = pageCheck(reader)
        if (bad) expect(failure).toBe('quick_check: CHECK constraint failed in evidence')
        else expect(failure).toBeUndefined()
        expect(linkCheck(reader)).toBeUndefined()
      } finally { reader.close(); writer.close() }
    }
  })
})
