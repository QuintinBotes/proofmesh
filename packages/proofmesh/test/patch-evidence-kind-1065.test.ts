import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #1065: a patch writes again the relationships that name a re-analysed file, and its first write decided the kind of the evidence they
// cite (#874), though a relationship or a symbol of a reused file, which the patch keeps and a clean index writes first, cites it too.
// FR10818 is the trace of FR10815 to FR10817.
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
const rows = (text: string) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> })
/** Indexes the repository, edits it, indexes it again (a patch) and cold, and returns both dumps. */
const patchedAndCold = (repo: string, edit: () => void) => {
  const warm = fresh(repo)
  index(warm, repo)
  edit()
  const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
  expect(was).toBe(clean)
  return { patched: dump(warm, was), cold: dump(cold, clean) }
}

describe('#1065 a patch gives evidence a reused file also cites the kind a clean index gives it', () => {
  it('FR10815 the first relationship of all decides: a reused Angular file\'s templateUrl stays a call_site when a re-analysed component is edited', () => {
    const repo = tmpDir('pm-evkind-')
    fs.cpSync(fixtureRepo('ts-angular'), repo, { recursive: true })
    const { patched, cold } = patchedAndCold(repo, () => fs.appendFileSync(path.join(repo, 'src/app/order-row.component.ts'), '\nexport function storeEdited(): number { return 1 }\n'))
    expect(patched).toBe(cold)
    const site = Buffer.from(fs.readFileSync(path.join(repo, 'src/app/order-list.component.ts'))).indexOf("'./order-list.component.html'")
    const file = rows(cold).find((r) => r.table === 'file' && r.row.path === 'src/app/order-list.component.ts')!.row.id
    expect(rows(cold).find((r) => r.table === 'evidence' && r.row.file_id === file && r.row.start_byte === site)!.row.source_kind).toBe('call_site')
  }, 300_000)

  it('FR10816 FR10817 a reused file\'s symbol is written first: its re-export site stays a declaration when the handler it names is edited', () => {
    const repo = tmpDir('pm-evkind-')
    for (const [p, text] of Object.entries({
      'package.json': '{ "name": "web", "private": true, "dependencies": { "next": "15.5.29" } }\n',
      'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
      'lib/handler.ts': 'export default function handler(req: unknown, res: unknown) { return [req, res] }\n',
      'pages/api/hook.ts': "export { default } from '../../lib/handler'\n",
    })) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    const { patched, cold } = patchedAndCold(repo, () => fs.appendFileSync(path.join(repo, 'lib/handler.ts'), '\nexport function storeEdited(): number { return 1 }\n'))
    expect(patched).toBe(cold)
    const endpoint = rows(cold).find((r) => r.table === 'symbol' && r.row.kind === 'endpoint')!
    expect(rows(cold).find((r) => r.table === 'evidence' && r.row.id === endpoint.row.evidence_id)!.row.source_kind).toBe('declaration')
  }, 300_000)
})
