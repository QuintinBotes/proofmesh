import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #874: a patch kept the copied snapshot's evidence row, so a table newly declared at a decorator call that was only a maps_to site stayed
// `reference_site`, where a clean index writes the symbol first and says `declaration`. FR9319 is the trace of FR9318.
const entity = (cls: string) => `import { Entity } from 'typeorm'\n@Entity('users')\nexport class ${cls} {}\n`
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]! }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#874 a patch writes the evidence kind a clean index writes', () => {
  it('FR9318 a table that moves to a file whose decorator call was only a maps_to site is declared there, patched as cold', () => {
    const repo = tmpDir('pm-evkind-')
    const files = { 'tsconfig.json': '{"compilerOptions":{"experimentalDecorators":true}}\n', 'a/user.ts': entity('User'), 'b/account.ts': entity('Account') }
    for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    const warm = fresh(repo)
    index(warm, repo)
    fs.writeFileSync(path.join(repo, 'a/user.ts'), 'export class User {}\n')
    const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
    expect(was.id).toBe(clean.id)
    const patched = dump(warm, was.id)
    expect(patched).toBe(dump(cold, clean.id))
    const table = patched.split('\n').map((l) => JSON.parse(l || 'null')).find((r) => r?.table === 'symbol' && r.row.kind === 'table')
    expect(table.row.stable_key).toBe('b/account.ts#users#table')
    const evidence = patched.split('\n').map((l) => JSON.parse(l || 'null')).find((r) => r?.table === 'evidence' && r.row.id === table.row.evidence_id)
    expect(evidence.row.source_kind).toBe('declaration')
  }, 300_000)
})
