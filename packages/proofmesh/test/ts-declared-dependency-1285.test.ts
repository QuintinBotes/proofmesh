import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir, withSnapshot } from './helpers.js'

// #1285: an uninstalled package the nearest package.json declares is an external import, so it leaves the file's imports complete.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const fresh = (repo: string) => { const d = tmpDir('pm-ts-1285-'); for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
}
const imports = (d: string) => withSnapshot(d, (db) => db.prepare("select f.path, a.resolution, a.reason, x.module, json_extract(a.detail, '$.package_specifier') as spec from assertion a join file f on f.id = a.source_id left join external_symbol x on a.target_kind = 'external' and x.id = a.target_id where a.type = 'imports' and a.source_kind = 'file' and a.resolution <> 'resolved' order by f.path, spec").all())
const caps = (d: string) => withSnapshot(d, (db) => Object.fromEntries((db.prepare("select path, json_extract(capabilities, '$.imports') as imports from file where path like 'apps/%' order by path").all() as Array<{ path: string; imports: string }>).map((r) => [r.path, r.imports])))

describe('#1285 a bare import of a package the nearest package.json declares is external, not import_unresolved', () => {
  it('FR12270 FR12271 FR12272 FR12273 FR12274 declared packages (dependencies, devDependencies, a scoped subpath) are resolved_external and leave imports complete; an undeclared one stays unresolved', () => {
    const repo = tmpDir('pm-ts-1285-repo-')
    write(repo, 'package.json', JSON.stringify({ name: 'acme', dependencies: { 'widget-ui': '18.0.0', '@acme/charts': '1.0.0' }, devDependencies: { 'widget-test': '2.0.0' } }))
    write(repo, 'libs/db/index.ts', 'export const q = 1;\n')
    write(repo, 'apps/web/src/main.ts', 'import { q } from "../../../libs/db/index";\nimport Widget from "widget-ui";\nimport { bar } from "@acme/charts/bar";\nexport const n = [q, Widget, bar];\n')
    write(repo, 'apps/web/src/other.ts', 'import { q } from "../../../libs/db/index";\nexport const m = q;\n')
    write(repo, 'apps/web/src/check.ts', 'import { expect } from "widget-test";\nexport const e = expect;\n')
    write(repo, 'apps/web/src/stray.ts', 'import { gizmo } from "gizmo-lib";\nexport const g = gizmo;\n')
    const warm = fresh(repo)
    same(warm, repo)
    expect(imports(warm)).toEqual([
      { path: 'apps/web/src/check.ts', resolution: 'resolved_external', reason: null, module: 'widget-test', spec: 'widget-test' },
      { path: 'apps/web/src/main.ts', resolution: 'resolved_external', reason: null, module: '@acme/charts/bar', spec: '@acme/charts/bar' },
      { path: 'apps/web/src/main.ts', resolution: 'resolved_external', reason: null, module: 'widget-ui', spec: 'widget-ui' },
      { path: 'apps/web/src/stray.ts', resolution: 'unresolved', reason: 'import_unresolved', module: null, spec: 'gizmo-lib' },
    ])
    expect(caps(warm)).toEqual({ 'apps/web/src/check.ts': 'complete', 'apps/web/src/main.ts': 'complete', 'apps/web/src/other.ts': 'complete', 'apps/web/src/stray.ts': 'partial' })
    write(repo, 'apps/web/src/other.ts', 'import { q } from "../../../libs/db/index";\nexport const m = q + 1;\n')
    same(warm, repo)
  }, 600_000)
})
