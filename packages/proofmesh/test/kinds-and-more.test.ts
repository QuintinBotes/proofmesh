import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { cli, tmpDir, tool, withSnapshot } from './helpers.js'

// #700 and #704, from the synthetic repros of the issues.
function indexed(files: Record<string, string>): string {
  const repo = fs.realpathSync(tmpDir('pm-kinds-'))
  for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' })
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'init')
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
  return d
}

describe('FR7200 a doc mention that names more than five candidates answers get_relationships', () => {
  it('lists the ambiguous mention with detail.more as a string', () => {
    const files: Record<string, string> = { 'package.json': '{"name":"app","version":"1.0.0"}', 'use.ts': '/** Renders a `Widget` on the page. */\nexport function render(): void {}\n' }
    for (let i = 1; i <= 7; i++) files[`pkg${i}/widget.ts`] = `export class Widget { id = ${i} }\n`
    const d = indexed(files)
    const env = tool(d, 'get_relationships', { subject_id: { name: 'Widget', path: 'pkg1/widget.ts' }, direction: 'in', types: ['references'], envelope: 'full' })
    expect(check('tools/get_relationships.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const rows = (env.data.relationships as Array<{ type: string; resolution: string; detail?: { more?: unknown } }>).filter((r) => r.resolution === 'ambiguous')
    expect(rows.map((r) => r.detail?.more)).toEqual(['2'])
  }, 180000)
})

describe('FR7201 FR7202 FR7203 FR7204 a struct, enum or union is the kind it is written as', () => {
  const kindsOf = (d: string) => Object.fromEntries(withSnapshot(d, (db) => db.prepare("select s.name, s.kind from symbol s join file f on f.id = s.file_id where f.path like 'src/%' and s.kind in ('class','struct','enum','interface')").all() as Array<{ name: string; kind: string }>).map((s) => [s.name, s.kind]))
  it('Rust: struct, union and enum are struct, struct and enum; a trait is an interface', () => {
    const d = indexed({
      'Cargo.toml': '[package]\nname = "p"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': "pub struct Semantics<'db, DB: ?Sized> { db: &'db DB }\npub struct Plain { pub x: u32 }\npub enum Mode { A, B }\npub union U { a: u32, b: f32 }\npub trait T {}\n",
    })
    expect(kindsOf(d)).toEqual({ Semantics: 'struct', Plain: 'struct', Mode: 'enum', U: 'struct', T: 'interface' })
    const found = tool(d, 'find_symbols', { text: 'Semantics', kinds: ['struct'], envelope: 'compact' })
    expect((found.data.symbols as unknown[]).length).toBe(1)
    // FR7203: an unused struct is still reported by default.
    expect(JSON.stringify(tool(d, 'find_unused', { envelope: 'compact' }).data)).toContain('"Plain"')
  }, 180000)
  it('C and C++: struct is struct, enum is enum, a C++ class stays a class', () => {
    const d = indexed({
      'src/a.c': 'struct S { int x; };\nenum E { A, B };\n',
      'src/b.cpp': 'struct P { int x; };\nenum class F { A };\nclass K { };\n',
    })
    expect(kindsOf(d)).toEqual({ S: 'struct', E: 'enum', P: 'struct', F: 'enum', K: 'class' })
  }, 180000)
})
