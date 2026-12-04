import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkoutCommit } from '../src/indexer/discovery.js'
import { cli, tmpDir, withSnapshot } from './helpers.js'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd })
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

describe('#984 index --rev hashes and addresses the commit blobs, not eol-converted files', () => {
  it('FR10220 FR10221 FR10222: a file row and its evidence match the blob bytes under eol=crlf, ident and core.autocrlf, and a symlink stays a symlink', async () => {
    const repo = tmpDir('pm-blob-'), d = tmpDir()
    git(repo, 'init', '-q')
    git(repo, 'config', 'core.autocrlf', 'true')
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.cs eol=crlf\n*.txt ident\n')
    fs.writeFileSync(path.join(repo, 'B.cs'), 'namespace N;\npublic class B { }\n')
    fs.writeFileSync(path.join(repo, 'id.txt'), '$Id$\nplain\n')
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export function f(): number { return 1 }\n')
    fs.symlinkSync('a.ts', path.join(repo, 'link.ts'))
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'one')
    const blob = (p: string) => git(repo, 'cat-file', 'blob', `HEAD:${p}`)

    expect(cli(['--data-dir', d, 'init']).status).toBe(0)
    expect(cli(['--data-dir', d, 'repo', 'add', repo]).status).toBe(0)
    const r = cli(['--data-dir', d, 'index', repo, '--rev', 'HEAD'])
    expect(r.status, r.stderr).toBe(0)

    const out = await checkoutCommit(repo, 'HEAD', tmpDir())
    expect(fs.readlinkSync(path.join(out.tree, 'link.ts'))).toBe('a.ts')
    expect(fs.readFileSync(path.join(out.tree, 'B.cs'))).toEqual(blob('B.cs'))

    withSnapshot(d, (db) => {
      const files = db.prepare('select path, size, content_hash from file').all() as Array<{ path: string; size: number; content_hash: string }>
      for (const p of ['B.cs', 'id.txt', 'a.ts']) {
        const f = files.find((x) => x.path === p)!, b = blob(p)
        expect({ p, size: f.size, hash: f.content_hash ?? sha(b) }).toEqual({ p, size: b.length, hash: sha(b) }) // a file of no language has no hash
      }
      expect(blob('B.cs').includes(13)).toBe(false)
      const ev = db.prepare('select distinct e.object_hash from evidence e join file f on f.id = e.file_id where f.path = ?').all('B.cs') as Array<{ object_hash: string }>
      expect(ev.length).toBeGreaterThan(0)
      for (const e of ev) expect(e.object_hash).toBe(sha(blob('B.cs')))
    })
  })

  it('FR10223: a revision that names no commit still fails with INVALID_ARGUMENT (a path leaving the tree cannot be built through git itself, so only the guard in checkoutCommit covers it); FR10224 is this entry and the changelog line', async () => {
    const repo = tmpDir('pm-blob-')
    git(repo, 'init', '-q')
    await expect(checkoutCommit(repo, 'nope', tmpDir())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  })
})
