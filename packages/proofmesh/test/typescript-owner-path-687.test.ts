import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, tmpDir, withSnapshot } from './helpers.js'

// #687: a table or an endpoint several files name was declared at its first site in program order, and the largest program came first, so
// a file added to another program moved it. It is declared by the smallest path that names it. Each step indexes the edited tree from the
// warm cache and compares it with a cold index of the same tree. FR9317 is the trace of FR9314 to FR9316.
const decorated = '{"compilerOptions":{"experimentalDecorators":true,"strict":%s}}\n'
const entity = (cls: string) => `import { Entity } from 'typeorm'\n@Entity('users')\nexport class ${cls} {}\n`
const server = "import express from 'express'\nconst app = express()\napp.get('/health', (req, res) => res.send('ok'))\n"
const FILES: Record<string, string> = {
  // Options that differ make two programs; b's is the larger, so it was read first.
  'a/tsconfig.json': decorated.replace('%s', 'true'),
  'a/user.ts': entity('User'),
  'a/app.ts': server,
  'b/tsconfig.json': decorated.replace('%s', 'false'),
  'b/account.ts': entity('Account'),
  'b/server.ts': server,
  'b/x1.ts': 'export const x1 = 1\n',
  'b/x2.ts': 'export const x2 = 2\n',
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
const owners = (d: string) => withSnapshot(d, (db) => db.prepare("select s.kind, s.qualified_name, f.path from symbol s join file f on f.id = s.file_id where s.kind in ('table', 'endpoint') order by s.kind, s.qualified_name").all())

describe('#687 a table or an endpoint several files name is declared by the smallest path', () => {
  const repo = tmpDir('pm-owner-')
  let warm = ''
  beforeAll(() => {
    for (const [p, text] of Object.entries(FILES)) write(repo, p, text)
    warm = fresh(repo)
    index(warm, repo)
  }, 180_000)
  /** Edits the tree, indexes it from the warm cache, checks it equals a cold index, and returns the owners. */
  const step = (edit: () => void) => {
    edit()
    const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
    expect(was).toBe(clean)
    expect(dump(warm, was)).toBe(dump(cold, clean))
    return owners(warm)
  }

  it('FR9314 FR9315 FR9316 the owner is the smallest path that names it, whichever program is larger, patched or cold', () => {
    // FR9314: the smaller program's file owns both, though the larger program was read first.
    expect(owners(warm)).toEqual([
      { kind: 'endpoint', qualified_name: 'GET health', path: 'a/app.ts' },
      { kind: 'table', qualified_name: 'users', path: 'a/user.ts' },
    ])
    // FR9315: making a's program the larger moves nothing.
    expect(step(() => { for (const n of [3, 4, 5]) write(repo, `a/y${n}.ts`, `export const y${n} = ${n}\n`) })).toEqual([
      { kind: 'endpoint', qualified_name: 'GET health', path: 'a/app.ts' },
      { kind: 'table', qualified_name: 'users', path: 'a/user.ts' },
    ])
    // FR9316: when the owner stops naming it, the next smallest path owns it, patched as cold; and back.
    expect(step(() => { write(repo, 'a/user.ts', 'export class User {}\n'); write(repo, 'a/app.ts', 'export const app = 1\n') })).toEqual([
      { kind: 'endpoint', qualified_name: 'GET health', path: 'b/server.ts' },
      { kind: 'table', qualified_name: 'users', path: 'b/account.ts' },
    ])
    expect(step(() => { write(repo, 'a/user.ts', entity('User')); fs.rmSync(path.join(repo, 'b/server.ts')) })).toEqual([
      { kind: 'table', qualified_name: 'users', path: 'a/user.ts' },
    ])
  }, 600_000)
})
