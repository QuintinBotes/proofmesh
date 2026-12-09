import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1293: outside Go a patch cleared and rewrote every environment-variable row, all of them coming back the same. It now leaves them when
// no re-analysed file reads, defines or had a variable and the definer files are as they were; one whose edit adds a call of a wrapper
// writes them again. FR12300 to FR12302 are the trace; FR12303 lists them.
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
const fresh = (repo: string) => {
  const d = tmpDir('pm-1293-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], DEBUG)
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), kept: r.stderr.includes('"msg":"patch left the environment variables as they were"'), again: r.stderr.includes('"msg":"patch writes the environment variables again"') }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const same = (repo: string, d: string, id: string) => {
  const clean = fresh(repo), c = index(clean, repo)
  expect(c.id).toBe(id)
  expect(dump(d, id)).toBe(dump(clean, c.id))
}
const write = (repo: string, files: Record<string, string>) => { for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), t) } }
const repoWith = () => {
  const repo = tmpDir('pm-1293-repo-')
  write(repo, {
    'package.json': '{ "name": "acme-widgets", "private": true }\n',
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler" }, "include": ["src"] }\n',
    '.env.example': 'ACME_URL=http://localhost\nACME_TOKEN=\n',
    'src/config.ts': "export const url = process.env.ACME_URL ?? 'http://localhost';\n",
    'src/env.ts': 'export function env(name: string): string | undefined {\n  return process.env[name];\n}\n',
    'src/token.ts': "import { env } from './env';\nexport const token = env('ACME_TOKEN');\n",
    'src/widget.ts': "import { url } from './config';\nexport function widget(): string {\n  return url;\n}\n",
  })
  return repo
}

describe('#1293 a patch leaves the environment-variable rows when no edit can change them', () => {
  it('FR12300 FR12301 FR12302 FR12303 an edit to a file that reads no variable leaves them; one that adds a wrapper call writes them again; each seals a cold index', () => {
    const repo = repoWith(), d = fresh(repo)
    index(d, repo)
    // FR12300 a body edit in a file that reads, defines and had no variable.
    fs.appendFileSync(path.join(repo, 'src/widget.ts'), 'export function gadget(): number {\n  return 1;\n}\n')
    const kept = index(d, repo)
    expect(kept.patched).toBe(true)
    expect(kept.kept).toBe(true)
    same(repo, d, kept.id)
    // FR12301 the same file now calls the wrapper: the rows are written again and gain the read at the call.
    fs.appendFileSync(path.join(repo, 'src/widget.ts'), "import { env } from './env';\nexport const secret = env('ACME_SECRET');\n")
    const again = index(d, repo)
    expect(again.patched).toBe(true)
    expect(again.kept).toBe(false)
    expect(again.again).toBe(true)
    same(repo, d, again.id)
    // FR12302 a definer file changes alongside an edit: the rows are not left.
    fs.appendFileSync(path.join(repo, '.env.example'), 'ACME_MODE=dev\n')
    fs.appendFileSync(path.join(repo, 'src/config.ts'), 'export const port = 8080;\n')
    const definer = index(d, repo)
    expect(definer.kept).toBe(false)
    same(repo, d, definer.id)
  }, 300_000)
})
