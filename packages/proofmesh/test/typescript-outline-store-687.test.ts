import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #687: the TypeScript adapter keeps each file's outline (its digest, shape, scope and words) in its store, keyed by all it is worked out
// from, and reads it back on a later index instead of walking the file again (FR11170 to FR11172).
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
/** The outline records of a data dir's store (keys of 64 hex digits; the vocabulary and other records are keyed otherwise), each with its word ids written as the words, so two stores' records compare. */
const outlines = (d: string) => {
  const [file] = fs.readdirSync(path.join(d, 'staging', 'store'), { recursive: true }).map(String).filter((f) => f.endsWith('typescript-outlines.json'))
  const lines = fs.readFileSync(path.join(d, 'staging', 'store', file!), 'utf8').split('\n').slice(1).map((l) => [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)] as const)
  const vocab = JSON.parse(lines.find(([k]) => k === 'vocab')![1]) as string[], words = (ids: number[]) => ids.map((i) => vocab[i])
  return new Map(lines.filter(([k]) => k.length === 64).map(([k, v]) => {
    const r = JSON.parse(v)
    return [k, { ...r, w: words(r.w), shape: { ...r.shape, restTokens: words(r.shape.restTokens), chunks: r.shape.chunks.map((c: { names: number[]; tokens: number[] }) => ({ ...c, names: words(c.names), tokens: words(c.tokens) })) } }]
  }))
}
const write = (repo: string, files: Record<string, string>) => { for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) } }

describe('#687 the TypeScript adapter keeps each file\'s outline in its store', () => {
  it('FR11170 FR11171: a later index reads back the outlines of unchanged files, as a cold index works them out, and seals what it seals', () => {
    const repo = tmpDir('pm-outline-store-')
    write(repo, {
      'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
      'globals.d.ts': 'declare const BUILD: string\n',
      // './later' does not resolve until later.ts is added: a.ts's text stays, but where its import resolves does not.
      'a.ts': "import { later } from './later'\nexport function a(): number { return 1 }\nexport const usesLater = () => later\n",
      'b.ts': "import { a } from './a'\nexport class B { run(): number { return a() + 1 } get size() { return 2 } }\n",
      'c.ts': "import express from 'express'\nimport { B } from './b'\nconst app = express()\nexport function start(): void { app.listen(1) }\nexport const b = new B()\n",
      // mount's call is a route only once server.ts's app is an Express application: routes.ts's text stays, its sites do not.
      'server.ts': 'export const app = { get(path: string, handler: () => number): void {} }\n',
      'routes.ts': "import { app } from './server'\nexport function mount(): void { app.get('/x', () => 1) }\n",
    })
    const warm = fresh(repo)
    index(warm, repo)
    // FR11170: one record per workspace file the outlines read.
    expect(outlines(warm).size).toBe(6)
    const step = (edit: () => void) => {
      edit()
      const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
      expect(was).toBe(clean)
      expect(dump(warm, was)).toBe(dump(cold, clean))
      // Every record the later index kept, read back or worked out, is the record a cold index works out under the same key.
      expect(outlines(warm)).toEqual(outlines(cold))
    }
    step(() => write(repo, { 'later.ts': 'export const later = 3\n' }))
    step(() => fs.appendFileSync(path.join(repo, 'b.ts'), 'export function more(): string { return BUILD }\n'))
    // A route makes its call a site a pass over every file reads, so start's body is no longer left out of c.ts's outline.
    step(() => write(repo, { 'c.ts': "import express from 'express'\nimport { B } from './b'\nconst app = express()\nexport function start(): void { app.get('/b', (_req, res) => res.send(String(new B().run()))) }\nexport const b = new B()\n" }))
    step(() => write(repo, { 'server.ts': "import express from 'express'\nexport const app = express()\n" }))
    step(() => fs.rmSync(path.join(repo, 'later.ts')))
  }, 600_000)
})
