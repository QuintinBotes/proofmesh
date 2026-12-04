import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, tmpDir, withSnapshot } from './helpers.js'

// #687: the TypeScript adapter keeps the checker's answers to its declaration pass in the store directory the host gives it, keyed by
// everything the checker can read for them, and replays them on the next index. Each step edits the tree, indexes it from the warm data
// dir (whose store holds the previous index's answers) and checks the snapshot equals a cold index of the same tree. FR10147 is the trace.
const FILES: Record<string, string> = {
  'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
  // Union members print in the order the checker made their types; x.ts's return type makes B first unless the store skips x.ts (#873).
  'shapes.ts': 'export interface A { name: string; a: number }\nexport interface B { name: string; b: number }\n',
  'x.ts': "import { B } from './shapes'\nexport function fx(): B { return { name: 'b', b: 1 } }\n",
  // A read of a property two union members declare: its target is read in path and position order, not the checker's.
  'y.ts': "import { A, B } from './shapes'\nexport function fy(v: A | B) { return v.name }\nexport const pick = (v: A | B) => (v.name ? v : undefined)\n",
  // An import that does not resolve yet: what `made` infers changes when dep.ts is added, though c.ts does not.
  'c.ts': "import { make } from './dep'\nexport const made = make()\nexport const used = () => made\n",
  'pkg.ts': "import { stamp } from 'stamper'\nexport const stamped = () => stamp()\n",
  'node_modules/stamper/package.json': '{"name":"stamper","version":"1.0.0","types":"index.d.ts"}\n',
  'node_modules/stamper/index.d.ts': 'export declare function stamp(): string;\n',
  'package.json': '{"name":"store","dependencies":{"stamper":"1.0.0"}}\n',
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  return /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const signature = (d: string, qualified: string) => withSnapshot(d, (db) => (db.prepare('select signature from symbol where qualified_name = ?').get(qualified) as { signature: string } | undefined)?.signature)
const nameTargets = (d: string) => withSnapshot(d, (db) => db.prepare("select f.path, t.qualified_name from assertion a join symbol t on t.id = a.target_id join symbol s on s.id = a.source_id join file f on f.id = s.file_id where a.type = 'references' and t.qualified_name like 'shapes:%.name' order by 1, 2").all())
const stores = (d: string) => fs.readdirSync(path.join(d, 'staging', 'store'), { recursive: true }).map(String).filter((f) => f.endsWith('typescript-declarations.json'))

describe('#687 the TypeScript adapter replays its stored declaration answers only where they still hold', () => {
  const repo = tmpDir('pm-store-')
  let warm = ''
  beforeAll(() => {
    for (const [p, text] of Object.entries(FILES)) write(repo, p, text)
    warm = fresh(repo)
    index(warm, repo)
  }, 180_000)
  /** Edits the tree, indexes it from the warm data dir and its store, and checks the snapshot equals a cold index of the same tree. */
  const step = (edit: () => void) => {
    edit()
    const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
    expect(was).toBe(clean)
    expect(dump(warm, was)).toBe(dump(cold, clean))
  }

  it('FR10140 the host gives the adapter a store directory per repository, and the TypeScript adapter keeps its declaration answers there', () => {
    expect(stores(warm)).toHaveLength(1)
    expect(stores(warm)[0]).toMatch(/typescript[/\\]typescript-declarations\.json$/)
  })

  it('FR10146 the TypeScript adapter reports version 0.2.36 or later and protocol 1.7', () => {
    const adapters = withSnapshot(warm, (db) => JSON.parse((db.prepare("select value from meta where key = 'adapters'").get() as { value: string }).value) as Array<{ id: string; version: string; protocol_version: string }>)
    const ts = adapters.find((a) => a.id === 'typescript')!
    expect(ts.version.split('.').map(Number).reduce((n, v) => n * 1000 + v, 0)).toBeGreaterThanOrEqual(2036)
    expect(ts.protocol_version).toBe('1.7')
  })

  it('FR10141 FR10142 a file whose checker history the store skips prints and resolves as a cold index does', () => {
    expect(signature(warm, 'y:pick')).toBe('pick(v: A | B): A | B | undefined')
    // FR10142: both reads of `v.name` name A's declaration, the earlier position in the smallest path, whichever type the checker made first.
    const reads = [{ path: 'y.ts', qualified_name: 'shapes:A.name' }, { path: 'y.ts', qualified_name: 'shapes:A.name' }]
    expect(nameTargets(warm)).toEqual([{ path: 'x.ts', qualified_name: 'shapes:B.name' }, ...reads])
    step(() => write(repo, 'x.ts', "import { A } from './shapes'\nexport function fx(): A { return { name: 'a', a: 1 } }\n"))
    expect(signature(warm, 'y:pick')).toBe('pick(v: A | B): A | B | undefined')
    expect(nameTargets(warm)).toEqual([{ path: 'x.ts', qualified_name: 'shapes:A.name' }, ...reads])
  }, 600_000)

  it('FR10143 adding or deleting a file that an unchanged file imports re-reads that file\'s declarations', () => {
    expect(signature(warm, 'c:made')).toBe(null)
    step(() => write(repo, 'dep.ts', 'export function make(): { id: number } { return { id: 1 } }\n'))
    expect(signature(warm, 'c:used')).toBe('used(): { id: number; }')
    step(() => fs.rmSync(path.join(repo, 'dep.ts')))
    expect(signature(warm, 'c:used')).toBe('used(): any')
  }, 600_000)

  it('FR10144 a changed installed package re-reads the declarations of the files whose program reads it', () => {
    expect(signature(warm, 'pkg:stamped')).toBe('stamped(): string')
    // A new installed version: the host builds whole (FR-004 fingerprints a package by its version), and the store must not answer for it.
    step(() => {
      write(repo, 'node_modules/stamper/package.json', '{"name":"stamper","version":"1.1.0","types":"index.d.ts"}\n')
      write(repo, 'node_modules/stamper/index.d.ts', 'export declare function stamp(): number;\n')
    })
    expect(signature(warm, 'pkg:stamped')).toBe('stamped(): number')
  }, 600_000)

  it('FR10145 a store the adapter cannot read is ignored, and a table\'s owner moves as cold when the store holds the old owner', () => {
    for (const f of stores(warm)) fs.writeFileSync(path.join(warm, 'staging', 'store', f), '{"version":')
    step(() => write(repo, 'z.ts', 'export const z = 1\n'))
    step(() => {
      write(repo, 'm/entity.ts', "import { Entity } from 'typeorm'\n@Entity('things')\nexport class Thing {}\n")
      write(repo, 'n/entity.ts', "import { Entity } from 'typeorm'\n@Entity('things')\nexport class Other {}\n")
    })
    const owner = () => withSnapshot(warm, (db) => db.prepare("select f.path from symbol s join file f on f.id = s.file_id where s.kind = 'table'").all())
    expect(owner()).toEqual([{ path: 'm/entity.ts' }])
    step(() => write(repo, 'm/entity.ts', 'export class Thing {}\n'))
    expect(owner()).toEqual([{ path: 'n/entity.ts' }])
  }, 600_000)
})
