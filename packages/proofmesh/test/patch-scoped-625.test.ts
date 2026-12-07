import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { trackChanges } from '../src/meshstore/delta.js'
import { aggregateFiles, dropUncited } from '../src/indexer/patch.js'
import { fillAggregates } from '../src/query/overview.js'
import { cli, tmpDir } from './helpers.js'

// #625: a one-edit patch works out the aggregates and the uncited evidence from the rows it wrote, not from every row (FR11090 to FR11093).
const SCHEMA = `
  create table symbol (id text primary key, file_id text not null, kind text not null, evidence_id text, detail text);
  create table edge (src text not null, type text not null, dst text not null, resolution text not null, assertion_id text not null, primary key (src, type, dst, assertion_id)) without rowid;
  create index edge_by_dst on edge (dst, type, src);
  create table file_link (src_file text not null, dst_file text not null, type text not null, n integer not null, primary key (src_file, dst_file, type)) without rowid;
  create table file_stat (file_id text primary key, symbols integer not null, entries integer not null) without rowid;
  create table evidence (id text primary key, file_id text not null, extractor text not null, object_hash text not null default 'h_before');
  create table file (id text primary key, content_hash text);
  create table assertion (id text primary key, detail text, target_kind text, target_id text);
  create table assertion_evidence (assertion_id text not null, evidence_id text not null, primary key (assertion_id, evidence_id));
  create table navigation_declaration (extractor text not null, stable_key text not null, evidence_id text not null, primary key (extractor, stable_key));
  create table navigation_use (file_id text not null, line integer not null, start_byte integer not null, extractor text not null, stable_key text not null, evidence_id text not null, primary key (file_id, line, start_byte, extractor, stable_key));
  create table local_binding (file_id text not null, declaration_byte integer not null, evidence_id text not null, primary key (file_id, declaration_byte));
  create table local_use (file_id text not null, line integer not null, start_byte integer not null, evidence_id text not null, primary key (file_id, line, start_byte));
  create table external_symbol (id text primary key);`
/** A snapshot of three files a to c, each with a module and a function, b and c calling a; and the same rows copied as the base of a patch. */
const pair = (extra = '') => {
  const dir = tmpDir('pm-scoped-'), file = path.join(dir, 'snap.db')
  const db = new Database(file)
  db.exec(SCHEMA + ';' + extra)
  for (const f of ['a', 'b', 'c']) {
    db.prepare("insert into evidence (id, file_id, extractor) values (?, ?, 'typescript')").run(`ev_${f}`, `file_${f}`)
    db.prepare("insert into symbol values (?, ?, 'module', ?, null), (?, ?, 'function', ?, null)").run(`sym_${f}_m`, `file_${f}`, `ev_${f}`, `sym_${f}_f`, `file_${f}`, `ev_${f}`)
  }
  db.exec("insert into edge values ('sym_b_f', 'calls', 'sym_a_f', 'resolved', 'as_1'), ('sym_c_f', 'calls', 'sym_a_f', 'resolved', 'as_2'), ('file_c', 'imports', 'file_a', 'resolved', 'as_3')")
  fillAggregates(db)
  db.close()
  fs.copyFileSync(file, path.join(dir, 'base.db'))
  const patched = new Database(file), base = new Database(path.join(dir, 'base.db'), { readonly: true })
  trackChanges(patched)
  return { db: patched, base }
}
const rows = (db: Database.Database) => ({ links: db.prepare('select * from file_link order by 1, 2, 3').all(), stats: db.prepare('select * from file_stat order by 1').all() })
const whole = (db: Database.Database) => { db.exec('delete from file_link; delete from file_stat'); fillAggregates(db); return rows(db) }

describe('#625 a patch works from the rows it wrote', () => {
  it('FR11090: the files whose aggregates may change are those of the symbols and edges the patch changed, and only their rows are worked out again', () => {
    const { db, base } = pair()
    // b now calls a function of its own instead of a's; c's call, which the patch wrote again unchanged, is no change.
    db.exec("delete from edge where src = 'sym_b_f'; insert into symbol values ('sym_b_g', 'file_b', 'function', 'ev_b', null); insert into edge values ('sym_b_f', 'calls', 'sym_b_g', 'resolved', 'as_4')")
    db.exec("insert or replace into edge values ('sym_c_f', 'calls', 'sym_a_f', 'resolved', 'as_2')")
    const files = aggregateFiles(db, base)!
    expect(files.sort()).toEqual(['file_a', 'file_b'])
    // A row of two files the patch did not touch is kept as it was, not worked out again.
    db.exec("insert into file_link values ('file_x', 'file_y', 'calls', 7)")
    fillAggregates(db, files)
    expect(db.prepare("select n from file_link where src_file = 'file_x'").pluck().get()).toBe(7)
    db.exec("delete from file_link where src_file = 'file_x'")
    const scoped = rows(db)
    expect(scoped).toEqual(whole(db))
  })

  it('FR11090: a patch that changes no symbol or edge works out no aggregate again', () => {
    const { db, base } = pair()
    db.exec("insert or replace into symbol values ('sym_a_f', 'file_a', 'function', 'ev_a', null)")
    expect(aggregateFiles(db, base)).toEqual([])
  })

  it('FR11091: only the evidence the patch wrote or uncited is dropped; evidence it left alone is not looked at', () => {
    // ev_old was cited by a symbol the patch removed; ev_left is in the same file, uncited in the copy and untouched by the patch.
    const { db: now, base: was } = pair("insert into evidence (id, file_id, extractor) values ('ev_old', 'file_b', 'typescript'), ('ev_left', 'file_b', 'typescript'); insert into symbol values ('sym_b_old', 'file_b', 'variable', 'ev_old', null)")
    now.exec("delete from symbol where id = 'sym_b_old'")
    dropUncited(now, ['file_b'], [], was)
    expect(now.prepare("select id from evidence where file_id = 'file_b' order by id").pluck().all()).toEqual(['ev_b', 'ev_left'])
  })

  it('FR11703: an uncited row over bytes a file still has is looked for among the rows the patch kept; one over bytes no file has is dropped', () => {
    // The patch removed the assertion citing ev_doc and ev_gone; a symbol it kept cites ev_doc in its documentation.
    const extra = "insert into evidence (id, file_id, extractor) values ('ev_doc', 'file_b', 'typescript'), ('ev_gone', 'file_b', 'typescript'); insert into assertion values ('as_doc', null, null, null); insert into assertion_evidence values ('as_doc', 'ev_doc'), ('as_doc', 'ev_gone'); insert into symbol values ('sym_b_doc', 'file_b', 'variable', 'ev_b', '{\"doc\":{\"evidence_id\":\"ev_doc\"}}')"
    for (const [bytes, left] of [['h_before', ['ev_b', 'ev_doc']], ['h_after', ['ev_b']]] as const) {
      const { db: now, base: was } = pair(`${extra}; insert into file values ('file_b', '${bytes}')`)
      now.exec("delete from assertion_evidence where assertion_id = 'as_doc'; delete from assertion where id = 'as_doc'")
      dropUncited(now, ['file_b'], [], was)
      expect(now.prepare("select id from evidence where file_id = 'file_b' order by id").pluck().all()).toEqual(left)
    }
  })

  it('FR11092: a one-edit index that moves a call to another file and drops a function seals the snapshot a clean index seals', () => {
    const repo = tmpDir('pm-scoped-repo-')
    const write = (p: string, text: string) => fs.writeFileSync(path.join(repo, p), text)
    write('a.ts', 'export function fa() { return 1 }\nexport function gone() { return 2 }\n')
    write('b.ts', "import { fa } from './a'\nexport function fb() { return fa() }\n")
    write('c.ts', 'export function fc() { return 3 }\n')
    const fresh = () => { const d = tmpDir(); for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
    const index = (d: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+) /.exec(r.stdout)![1]! }
    const dump = (d: string, id: string) => cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]).stdout
    const warm = fresh()
    index(warm)
    write('a.ts', 'export function fa() { return 1 }\n')
    write('b.ts', "import { fc } from './c'\nexport function fb() { return fc() }\n")
    const patched = index(warm), cold = fresh(), clean = index(cold)
    expect(patched).toBe(clean)
    expect(dump(warm, patched)).toBe(dump(cold, clean))
  }, 120_000)
})
