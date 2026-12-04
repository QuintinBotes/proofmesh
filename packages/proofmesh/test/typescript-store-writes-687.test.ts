import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir, withSnapshot } from './helpers.js'

// #687: the TypeScript adapter keeps each file's part of its declaration pass in its store (the writes it made to the state later passes
// read, and its declarations) and replays it on a later index instead of running the pass for the file. A one-edit index, with every other
// file replayed, must seal what a cold index of the same tree seals. FR10783 is the trace.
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
/** The store's entries, one per indexed file, and how many of them hold the file's writes. */
const replayable = (d: string) => {
  const [file] = fs.readdirSync(path.join(d, 'staging', 'store'), { recursive: true }).map(String).filter((f) => f.endsWith('typescript-declarations.json'))
  const entries = fs.readFileSync(path.join(d, 'staging', 'store', file!), 'utf8').split('\n').slice(1)
  return { entries: entries.length, writes: entries.filter((e) => e.includes('"w":[')).length }
}
/** Edits the tree, indexes it from the warm data dir, and checks the snapshot equals a cold index of the same tree. */
const step = (warm: string, repo: string, edit: () => void) => {
  edit()
  const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
  expect(was).toBe(clean)
  expect(dump(warm, was)).toBe(dump(cold, clean))
}
const sources = (repo: string) => fs.readdirSync(repo, { recursive: true }).map(String).filter((f) => /\.ts$/.test(f) && !/(^|[/\\])node_modules[/\\]|\.test\.ts$/.test(f)).sort()

describe('#687 the TypeScript adapter replays each unchanged file\'s part of its declaration pass from its store', () => {
  // Express and NestJS routes, Next.js routes, Prisma and TypeORM tables, Vue and Svelte components, Angular, heritage, a GraphQL resolver map.
  it.each(['ts-routes', 'ts-nextjs', 'ts-prisma', 'ts-typeorm', 'ts-vue', 'ts-svelte', 'ts-angular', 'ts-heritage', 'seams-schema'])('FR10780 FR10782 %s: a one-edit index seals what a cold index seals', (fixture) => {
    const repo = tmpDir('pm-store-writes-')
    fs.cpSync(fixtureRepo(fixture), repo, { recursive: true })
    const warm = fresh(repo)
    index(warm, repo)
    // FR10780: every file's entry holds its writes.
    const kept = replayable(warm)
    expect(kept.entries).toBeGreaterThan(1)
    expect(kept.writes).toBe(kept.entries)
    // The first and last file in path order. #1065: on main too, an edit of ts-angular's last file patches an evidence kind a cold index does not give.
    for (const file of sources(repo).filter((_, i, all) => i === 0 || (i === all.length - 1 && fixture !== 'ts-angular'))) step(warm, repo, () => fs.appendFileSync(path.join(repo, file), '\nexport function storeEdited(): number { return 1 }\n'))
  }, 600_000)

  it('FR10781 a table moves to the next smallest path that names it when its owner stops naming it, the new owner replayed', () => {
    const repo = tmpDir('pm-store-writes-')
    for (const [p, text] of Object.entries({
      'tsconfig.json': '{"compilerOptions":{"experimentalDecorators":true}}\n',
      'm/entity.ts': "import { Entity } from 'typeorm'\n@Entity('things')\nexport class Thing {}\n",
      'n/entity.ts': "import { Entity } from 'typeorm'\n@Entity('things')\nexport class Other {}\n",
    })) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    const warm = fresh(repo)
    index(warm, repo)
    const owner = () => withSnapshot(warm, (db) => db.prepare("select f.path from symbol s join file f on f.id = s.file_id where s.kind = 'table'").all())
    expect(owner()).toEqual([{ path: 'm/entity.ts' }])
    step(warm, repo, () => fs.writeFileSync(path.join(repo, 'm/entity.ts'), 'export class Thing {}\n'))
    expect(owner()).toEqual([{ path: 'n/entity.ts' }])
    step(warm, repo, () => fs.writeFileSync(path.join(repo, 'm/entity.ts'), "import { Entity } from 'typeorm'\n@Entity('things')\nexport class Thing {}\n"))
    expect(owner()).toEqual([{ path: 'm/entity.ts' }])
  }, 600_000)
})
