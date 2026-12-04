import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { bodyHasher, fillBodyHashes } from '../src/indexer/body-hash.js'
import { idleWork } from '../src/indexer/idle.js'
import { fileTermWriter, fillTerms } from '../src/indexer/terms.js'
import { readSql } from '../src/core/schemas.js'
import { EvidenceStore } from '../src/evidence/store.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { cli, copyFixture, tmpDir, withSnapshot } from './helpers.js'

// #624 (FR10804 is the trace of FR10800 to FR10803): a whole build does part of its write stages while it waits for the adapters, writes
// each relationship's site with its row, and starts counting metrics before its relationships are written.
describe('#624 the write stages of a whole build', () => {
  const tick = () => new Promise((r) => setImmediate(r))

  it('FR10800 runs idle jobs only while a reply is awaited and no output was read just now, and drops what is left on stop or a failure', async () => {
    const db = new Database(':memory:')
    const ran: number[] = []
    let lastRead = -Infinity
    const idle = idleWork(db, () => lastRead)
    for (let i = 0; i < 3; i++) idle.add(() => ran.push(i))
    await tick()
    // Nothing runs between waits.
    expect(ran).toEqual([])
    // Output read a moment ago: a reply is arriving, and nothing runs until it has gone quiet.
    lastRead = performance.now() + 60_000
    await idle.during(new Promise((r) => setTimeout(r, 20)))
    expect(ran).toEqual([])
    lastRead = -Infinity
    let answer!: (v: string) => void
    const reply = idle.during(new Promise<string>((r) => { answer = r }))
    for (let i = 0; i < 50 && ran.length < 3; i++) await tick()
    expect(ran).toEqual([0, 1, 2])
    answer('done')
    expect(await reply).toBe('done')
    // A job that throws stops the work: what it leaves, the stage does.
    const failing = idleWork(db, () => -Infinity)
    failing.add(() => { throw new Error('boom') })
    failing.add(() => ran.push(9))
    await failing.during(new Promise((r) => setTimeout(r, 20)))
    expect(ran).toEqual([0, 1, 2])
    idle.stop()
    idle.add(() => ran.push(7))
    await idle.during(new Promise((r) => setTimeout(r, 20)))
    expect(ran).toEqual([0, 1, 2])
  })

  it('FR10801 fills terms and body hashes as a fill of them all does, whatever was written early, and none for a file that did not end indexed', () => {
    const data = tmpDir(), store = new EvidenceStore(data)
    const text = 'export function totalOf(items) {\n  return items.length\n}\n'
    const hash = store.put(Buffer.from(text))
    const build = (early: boolean) => {
      const db = new Database(path.join(tmpDir(), 's.db'))
      db.exec(readSql(`snapshot-format/${FORMAT_VERSION}.sql`))
      // As the index host's staging file: rows whose evidence is not written here.
      db.pragma('foreign_keys = OFF')
      const file = db.prepare("insert into file (id, path, content_hash, size, language, disposition, disposition_detail, capabilities) values (?, ?, null, 1, 'typescript', 'pending', null, '{}')")
      const symbol = db.prepare("insert into symbol (id, file_id, kind, name, qualified_name, start_byte, end_byte, start_line, end_line, stable_key, evidence_id) values (?, ?, 'function', 'totalOf', 'totalOf', 0, ?, 1, 3, ?, 'e')")
      for (const f of ['a', 'b']) { file.run(f, `${f}.ts`); symbol.run(`s${f}`, f, text.length - 1, `${f}.ts#totalOf`) }
      if (early) {
        // Both files' rows written while the adapters ran; b then failed, so its rows must go.
        const terms = fileTermWriter(db, store), hashes = bodyHasher(db, store, true)
        for (const f of ['a', 'b']) { terms({ id: f, path: `${f}.ts`, content_hash: hash }); hashes({ id: f, content_hash: hash }) }
      }
      db.prepare("update file set disposition = 'indexed', content_hash = ? where id = 'a'").run(hash)
      db.prepare("update file set disposition = 'failed' where id = 'b'").run()
      fillTerms(db, store)
      expect(fillBodyHashes(db, store)).toEqual([])
      const out = {
        terms: db.prepare('select * from term order by term, file_id').all(),
        files: db.prepare('select * from term_file order by file_id').all(),
        hashes: db.prepare('select id, body_hash, body_tokens from symbol order by id').all(),
      }
      db.close()
      return out
    }
    const whole = build(false), early = build(true)
    expect(early).toEqual(whole)
    expect(whole.files).toEqual([{ file_id: 'a', terms: expect.any(Number) }])
    expect(whole.hashes).toEqual([{ id: 'sa', body_hash: expect.any(String), body_tokens: expect.any(Number) }, { id: 'sb', body_hash: null, body_tokens: null }])
  })

  it('FR10802 FR10803 writes each assertion its first evidence as its site, and counts metrics from before the relationships are written', () => {
    const d = tmpDir(), repo = copyFixture()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const r = cli(['--data-dir', d, 'index', repo, '--timings'])
    expect(r.status, r.stderr).toBe(0)
    const stages = r.stdout.split('\n').map((l) => /^ {2}(write: [a-z ]+) \d+$/.exec(l)?.[1]).filter(Boolean)
    expect(stages.indexOf('write: file status')).toBeLessThan(stages.indexOf('write: relationships'))
    withSnapshot(d, (db) => {
      const first = `select f.path, e.start_byte from assertion_evidence ae join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
        where ae.assertion_id = a.id order by f.path, e.start_byte limit 1`
      const wrong = db.prepare(`select count(*) from assertion a where site_path is not coalesce((select path from (${first})), '') or site_byte is not coalesce((select start_byte from (${first})), 0)`).pluck().get()
      expect(wrong).toBe(0)
      // Some assertions cite several sites, so the first of them is not simply the one written first.
      expect(db.prepare('select count(*) from (select assertion_id from assertion_evidence group by assertion_id having count(*) > 1)').pluck().get()).toBeGreaterThan(0)
      expect(db.prepare("select count(*) from symbol where kind in ('function', 'method') and lines is null").pluck().get()).toBe(0)
    })
  }, 120000)
})
