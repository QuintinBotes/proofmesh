import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { rustHeir } from '../src/scip/rust-heritage.js'
import { encode, type Doc } from './helpers-scip.js'
import { cli, indexedRepo, ROOT, tmpDir, withSnapshot } from './helpers.js'

// FR6800 to FR6804: what a Rust `use` imports, which crates a test sees, and an `impl Trait for Type` in a SCIP index.
const files = {
  'Cargo.toml': '[package]\nname = "kit"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["check"]\n',
  'src/lib.rs': 'pub mod map;\npub mod set;\n\npub use crate::map::Table;\n',
  'src/map.rs': 'mod walk;\npub use self::walk::Walk;\n\npub struct Table;\n',
  'src/map/walk.rs': 'pub trait Walk {}\n',
  'src/set.rs': 'use crate::map::Walk;\nuse super::Table;\n\npub struct Bag;\n',
  'check/Cargo.toml': '[package]\nname = "check"\nversion = "0.1.0"\n\n[dev-dependencies]\nkit = { path = ".." }\n',
  'check/src/lib.rs': '#![cfg(test)]\n\nuse kit::Table;\n',
  'check/src/plain.rs': 'use kit::Table;\n',
}
/** The `imports` rows of a file as [line, resolution, the files its candidates are in]. */
const importsOf = (db: Database.Database, file: string) => (db.prepare("select a.id, a.resolution, min(ev.start_line) as line from assertion a join file f on f.id = a.source_id join assertion_evidence ae on ae.assertion_id = a.id join evidence ev on ev.id = ae.evidence_id where a.type = 'imports' and a.origin = 'syntax' and f.path = ? group by a.id order by line").all(file) as Array<{ id: string; resolution: string; line: number }>)
  .map((r) => [r.line, r.resolution, (db.prepare('select distinct f.path as p from assertion_candidate c join symbol s on s.id = c.symbol_id join file f on f.id = s.file_id where c.assertion_id = ? order by p').all(r.id) as Array<{ p: string }>).map((c) => c.p)])

describe('FR6800 FR6801 a Rust use imports the modules it walks through, and a test crate sees its dev-dependencies', () => {
  it('FR6800 `use crate::map::Walk` imports map.rs, the module the path walks through, besides walk.rs, where the re-exported trait is; `mod walk;` and `use self::walk::Walk` stay one file each', async () => {
    const { dataDir } = await indexedRepo(files)
    const found = withSnapshot(dataDir, (db) => ({ set: importsOf(db, 'src/set.rs'), map: importsOf(db, 'src/map.rs') }))
    // `crate::map::Walk`: the trait's file and the module map's. A path to a crate root imports no file of its own (`super::Table` is lib.rs's Table, declared in map.rs).
    expect(found.set[0]).toEqual([1, 'ambiguous', ['src/map.rs', 'src/map/walk.rs']])
    expect(found.set[1]).toEqual([2, 'candidate', ['src/map.rs']])
    expect(found.map).toEqual([[1, 'candidate', ['src/map/walk.rs']], [2, 'candidate', ['src/map/walk.rs']]])
  }, 240000)

  it('FR6801 a crate that only a `#![cfg(test)]` file or a tests/ file uses may use its dev-dependency; a file of the crate that is not test code may not', async () => {
    const { dataDir } = await indexedRepo(files)
    const found = withSnapshot(dataDir, (db) => ({ test: importsOf(db, 'check/src/lib.rs'), plain: importsOf(db, 'check/src/plain.rs').map((r) => r[1]) }))
    expect(found.test).toEqual([[3, 'candidate', ['src/map.rs']]])
    expect(found.plain).toEqual(['unresolved'])
  }, 240000)
})

describe('FR6802 rust-analyzer records no implementation, so an impl header is read as one', () => {
  const text = 'impl<K> Entries for IndexMap<K, V> {}\nimpl<T> std::fmt::Debug for &\'a Set<T> where T: Debug {}\nstruct S<T: Entries>(T);\nimpl Entries for Vec<IndexMap> {}\n'
  const at = (needle: string, from = 0) => { const i = text.indexOf(needle, from); return { start_byte: i, end_byte: i + needle.length, symbol: `p ${needle}#` } }
  const last = text.lastIndexOf('Entries')
  const all = [at('Entries'), at('IndexMap'), at('Debug'), at('Set'), at('Entries', 80), { start_byte: last, end_byte: last + 7, symbol: 'p Entries#' }, at('Vec'), at('IndexMap', 120)].sort((a, b) => a.start_byte - b.start_byte)

  it('FR6802 the type after `for` is the heir of the trait before it, through a path, a reference and generics; a bound, a `for` inside a type and a trait that is no impl header are none', () => {
    const heir = (needle: string, from = 0) => rustHeir(text, at(needle, from), all)
    expect(heir('Entries')).toBe('p IndexMap#')
    expect(heir('Debug')).toBe('p Set#')
    expect(heir('Entries', 80)).toBeUndefined()
    expect(heir('IndexMap')).toBeUndefined()
  })

  it('FR6802 an impl for a type outside the index names the outside type, which the adapter finds no definition for', () => {
    expect(rustHeir(text, { start_byte: last, end_byte: last + 7 }, all)).toBe('p Vec#')
  })
})

describe('FR6803 a Rust use and impl read from a SCIP index', () => {
  const P = 'rust-analyzer cargo kit 0.1.0 '
  const repoFiles = {
    'Cargo.toml': '[package]\nname = "kit"\nversion = "0.1.0"\n',
    'src/lib.rs': 'pub mod map;\npub mod set;\npub mod walk;\n',
    'src/map.rs': 'pub struct Table {}\n',
    'src/walk.rs': 'pub trait Walk {}\n',
    'src/set.rs': 'use crate::{map::Table, walk::Walk};\n\npub struct Bag {}\n\nimpl Walk for Bag {}\n',
  }
  const span = (file: string, needle: string, line = 0) => {
    const lines = repoFiles[file as keyof typeof repoFiles]!.split('\n'), l = lines.findIndex((x, i) => i >= line && x.includes(needle)), c = lines[l]!.indexOf(needle)
    return [l, c, c + needle.length]
  }
  const whole = (file: string) => [0, 0, repoFiles[file as keyof typeof repoFiles]!.split('\n').length - 1, 0]

  it('FR6803 a use lists several names and walks through modules: every file the index defines one in is imported, one row each; an impl Trait for Type is an implements row from the type to the trait', () => {
    const repo = fs.realpathSync(tmpDir('pm-rustscip-'))
    for (const [p, t] of Object.entries(repoFiles)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), t) }
    const mod = (name: string, file: string): Doc['occurrences'][number] => ({ symbol: `${P}${name}/`, range: whole(file), enclosing: whole(file), def: true })
    const docs: Doc[] = [
      { path: 'src/lib.rs', language: 'rust', typed: true, occurrences: [mod('lib', 'src/lib.rs')], symbols: [{ symbol: `${P}lib/`, kind: 29 }] },
      { path: 'src/map.rs', language: 'rust', typed: true, occurrences: [mod('map', 'src/map.rs'), { symbol: `${P}map/Table#`, range: span('src/map.rs', 'Table'), enclosing: [0, 0, 0, 19], def: true }], symbols: [{ symbol: `${P}map/`, kind: 29 }, { symbol: `${P}map/Table#`, kind: 49 }] },
      { path: 'src/walk.rs', language: 'rust', typed: true, occurrences: [mod('walk', 'src/walk.rs'), { symbol: `${P}walk/Walk#`, range: span('src/walk.rs', 'Walk'), enclosing: [0, 0, 0, 17], def: true }], symbols: [{ symbol: `${P}walk/`, kind: 29 }, { symbol: `${P}walk/Walk#`, kind: 53 }] },
      { path: 'src/set.rs', language: 'rust', typed: true, occurrences: [
        { symbol: `${P}map/`, range: span('src/set.rs', 'map') }, { symbol: `${P}map/Table#`, range: span('src/set.rs', 'Table') },
        { symbol: `${P}walk/`, range: span('src/set.rs', 'walk') }, { symbol: `${P}walk/Walk#`, range: span('src/set.rs', 'Walk') },
        { symbol: `${P}set/Bag#`, range: span('src/set.rs', 'Bag'), enclosing: [2, 0, 2, 17], def: true },
        { symbol: `${P}walk/Walk#`, range: span('src/set.rs', 'Walk', 4) }, { symbol: `${P}set/Bag#`, range: span('src/set.rs', 'Bag', 4) },
      ], symbols: [{ symbol: `${P}set/Bag#`, kind: 49 }] },
    ]
    const index = path.join(tmpDir('pm-rustscip-index-'), 'kit.scip')
    fs.writeFileSync(index, encode(repo, 'rust-analyzer', docs))
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['scip', 'add', repo, index], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
    const out = withSnapshot(d, (db) => ({
      imports: (db.prepare("select tf.path as dst, min(ev.start_line) as line from assertion a join file f on f.id = a.source_id join file tf on tf.id = a.target_id and a.target_kind = 'file' join assertion_evidence ae on ae.assertion_id = a.id join evidence ev on ev.id = ae.evidence_id where a.adapter = 'scip' and a.type = 'imports' and f.path = 'src/set.rs' group by a.id order by dst").all() as Array<{ dst: string; line: number }>).map((r) => [r.line, r.dst]),
      implements: (db.prepare("select s.qualified_name as src, t.qualified_name as dst, a.resolution, a.origin from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.adapter = 'scip' and a.type = 'implements'").all() as Array<Record<string, string>>).map((r) => [r.src, r.dst, r.resolution, r.origin]),
    }))
    expect(out.imports).toEqual([[1, 'src/map.rs'], [1, 'src/walk.rs']])
    expect(out.implements).toEqual([['src/set:Bag', 'src/walk:Walk', 'resolved', 'semantic_resolver']])
  }, 240000)
})

describe('FR6804 the Rust implementers truth comes from rustdoc, in rust-analyzer\'s own symbols', () => {
  const P = 'rust-analyzer cargo kit 0.1.0 '
  const index = { documents: [
    { relative_path: 'src/lib.rs', occurrences: [{ symbol: `${P}Walk#`, symbol_roles: 1 }, { symbol: `${P}map/Table#`, symbol_roles: 1 }] },
    { relative_path: 'src/set.rs', occurrences: [{ symbol: `${P}set/Bag#`, symbol_roles: 1 }] },
  ] }
  const paths = { 1: { crate_id: 0, path: ['kit', 'Walk'] }, 2: { crate_id: 0, path: ['kit', 'set', 'Bag'] }, 3: { crate_id: 0, path: ['kit', 'map', 'Table'] }, 4: { crate_id: 1, path: ['core', 'clone', 'Clone'] } }
  const impl = (trait: number, type: number, more: object = {}) => ({ inner: { impl: { trait: { id: trait }, for: { resolved_path: { id: type } }, ...more } } })
  const run = (rustdoc: unknown) => spawnSync('python3', ['-B', '-c',
    "import json, runpy, sys\nm = runpy.run_path(sys.argv[1])\nd = json.load(sys.stdin)\nprint(json.dumps(m['rustdoc_implementations'](d['rustdoc'], d['index'], 'kit')))", path.join(ROOT, 'bench/graph-bench/go-truth.py')],
  { input: JSON.stringify({ rustdoc, index }), encoding: 'utf8' })

  it('FR6804 a trait impl of the crate is a relationship between the symbols the index defines; a blanket, a synthetic and an outside-trait impl, and an inherent impl, are none', () => {
    const result = run({ paths, index: {
      a: impl(1, 2), b: impl(1, 3, { blanket_impl: { generic: 'T' } }), c: impl(1, 3, { is_synthetic: true }), d: impl(4, 2), e: { inner: { impl: { trait: null, for: { resolved_path: { id: 2 } } } } }, f: { inner: { function: {} } },
    } })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([['relationship', 'src/set.rs', `${P}set/Bag#`, { symbol: `${P}Walk#`, is_implementation: true }]])
  })

  it('FR6804 a path the index does not define fails the run rather than guess', () => {
    const result = run({ paths: { ...paths, 5: { crate_id: 0, path: ['kit', 'gone', 'Ghost'] } }, index: { a: impl(1, 5) } })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('kit::gone::Ghost')
  })
})
