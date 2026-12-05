import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir, tool } from './helpers.js'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
const put = (repo: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }

/**
 * One repository made of fixtures side by side: C# endpoints, channels and jobs (cs-frameworks), TypeScript routes and Prisma tables (ts-prisma),
 * deploy files, environment variables, business rules (ts-rules) and SQL schema (schema-facts), with two areas that import each other
 * and a service identity map: so every section of the docs has something in it.
 */
function repository() {
  const repo = tmpDir('pm-docs-'), d = tmpDir()
  for (const [from, to] of [['cs-frameworks', 'shop'], ['ts-prisma', 'api'], ['deploy-files', 'deploy'], ['env-vars', 'env'], ['ts-rules', 'rules'], ['schema-facts', 'schema']]) fs.cpSync(fixtureRepo(from!), path.join(repo, to!), { recursive: true })
  put(repo, 'web/src/index.ts', "import { greet } from '../../lib/src/util'\nexport const hello = greet('docs')\n")
  put(repo, 'lib/src/util.ts', 'export const greet = (name: string) => `hello ${name}`\n')
  put(repo, '.proofmesh/services.yaml', `schema_version: "0.1"\nservices:\n  - id: service:docs/shop\n    repository: ${path.basename(repo)}\n    path: shop\n    workloads: [shop-api]\n  - id: service:docs/web\n    repository: ${path.basename(repo)}\n    path: web\n`)
  git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'docs fixture')
  expect(cli(['--data-dir', d, 'init']).status).toBe(0)
  expect(cli(['--data-dir', d, 'repo', 'add', repo]).status).toBe(0)
  const indexed = cli(['--data-dir', d, 'index', repo])
  expect(indexed.status, indexed.stderr).toBe(0)
  const render = (out: string) => { const r = cli(['--data-dir', d, 'docs', repo, '--out', out]); expect(r.status, r.stderr).toBe(0); return r }
  return { repo, d, commit: git(repo, 'rev-parse', 'HEAD'), render }
}
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), 'utf8')
/** The bullets of a document outside its Limits section. */
const bullets = (text: string) => text.split('\n## Limits')[0]!.split('\n').filter((l) => /^\s*- /.test(l))

describe('FR5700 FR5701 FR5702 FR5703 FR5704 FR5705 FR5706 FR5707 FR10873 proofmesh docs', () => {
  let r: ReturnType<typeof repository>
  let out: string
  beforeAll(() => { r = repository(); out = tmpDir('pm-docs-out-'); r.render(out) }, 600000)

  it('FR5700 writes architecture.md and api.md carrying the snapshot id and the commit', () => {
    const snapshot = (tool(r.d, 'list_repositories').data as { repositories: Array<{ snapshot: { id: string } }> }).repositories[0]!.snapshot.id
    for (const file of ['architecture.md', 'api.md']) {
      const text = read(out, file)
      expect(text).toContain(`snapshot \`${snapshot}\``)
      expect(text).toContain(`commit \`${r.commit}\``)
    }
  })

  it('FR5701 renders the same text for the same snapshot, into any directory', () => {
    const again = tmpDir('pm-docs-out-')
    r.render(again)
    for (const file of ['architecture.md', 'api.md']) expect(read(again, file)).toBe(read(out, file))
  })

  it('FR5702 every bullet cites a file and line that exist in the repository', () => {
    for (const file of ['architecture.md', 'api.md']) {
      const text = read(out, file), found = bullets(text)
      expect(found.length, file).toBeGreaterThan(20)
      for (const b of found) {
        const cites = [...b.matchAll(/`([^`\s]+):(\d+)`/g)]
        expect(cites.length, b).toBeGreaterThan(0)
        for (const [, p, line] of cites) {
          const full = path.join(r.repo, p!)
          expect(fs.existsSync(full), `${p} in: ${b}`).toBe(true)
          expect(Number(line), b).toBeLessThanOrEqual(fs.readFileSync(full, 'utf8').split('\n').length)
        }
      }
    }
  })

  it('FR5703 architecture.md lists areas and what they depend on, the service identity, workloads, environment variables and business rules, each cited', () => {
    const text = read(out, 'architecture.md')
    expect(text).toContain('- `shop/src`: ')
    expect(text).toMatch(/- `web\/src` depends on `lib\/src` through 1 imports site, the first at `web\/src\/index.ts:1`/)
    expect(text).toMatch(/- `service:docs\/shop`: repository `[^`]+`, path `shop`, workloads `shop-api`, declared at `\.proofmesh\/services\.yaml:3`/)
    expect(text).toContain('- `service:docs/web`: ')
    expect(text).toContain('- workload `Deployment/api` at `deploy/deploy/api.yaml:1`')
    expect(text).toContain('- job `Shop.Application.CacheWarmer` at `shop/src/Shop.Application/Workers.cs:13`')
    expect(text).toMatch(/- `DATABASE_URL`: read by .*`env\/src\/config\.ts:3`.*; set at /)
    expect(text).toMatch(/### `rules\/src`\n\n(- .*\n)*- threshold by throw: `if \(quantity <= 0\)` in `rules\/src\/orders:place` at `rules\/src\/orders\.ts:30` \(inferred\)/)
  })

  it('FR5704 api.md lists endpoints with their handlers, channels published and consumed, and tables with schema, readers and writers', () => {
    const text = read(out, 'api.md')
    expect(text).toContain('- `GET api/Orders/{id}` is handled by `Shop.Api.OrdersController.Get` (declared at `shop/src/Shop.Api/Controllers.cs:13`), routed at `shop/src/Shop.Api/Controllers.cs:13`')
    expect(text).toMatch(/- channel `orders\.placed`: published by `[^`]+PublishPlacedAsync` at `shop\/src\/Shop\.Application\/Workers\.cs:30`; consumed by `[^`]+ShippingListener\.Start` at `shop\/src\/Shop\.Application\/Workers\.cs:39`/)
    expect(text).toContain('- table `sales.orders` declared at `api/prisma/schema.prisma:30`')
    expect(text).toContain('  - written by `api/src/orders:OrderService.place` (create) at `api/src/orders.ts:7`')
    expect(text).toContain('  - reached by endpoint `POST api/orders` at `api/src/routes.ts:10`')
    expect(text).toMatch(/- table `legacy\.audit_log` declared at `schema\/db\/legacy\.sql:3`\n(  - .*\n)*  - column `body` `MEDIUMTEXT` not null at `schema\/db\/legacy\.sql:5`/)
  })

  it('FR5705 states what the graph could not say as limits, and that the files stay local', () => {
    const api = read(out, 'api.md'), arch = read(out, 'architecture.md')
    expect(api).toMatch(/## Limits\n\n(- .*\n)*- 2 endpoints have no resolved handler\./)
    expect(api).toContain('- A channel whose name is not a compile-time constant is not listed')
    expect(api).toContain('- No DDL or migration in the snapshot declares the columns of ')
    expect(arch).toContain('- Everything here is as of the snapshot, not the working tree.')
    for (const text of [api, arch]) expect(text).toContain('These files stay on this machine. They are not covered by the export allowlist and redaction (#596)')
    expect(api).toContain('- `GET inventory/{sku}` declared at `shop/src/Shop.Clients/Clients.cs:8`, its handler is not resolved')
  })

  it('FR5700 refuses without --out and for a repository with no snapshot', () => {
    expect(cli(['--data-dir', r.d, 'docs', r.repo]).stderr).toContain('usage: proofmesh docs <repository> --out <dir>')
    const d = tmpDir(), empty = tmpDir('pm-docs-empty-')
    expect(cli(['--data-dir', d, 'init']).status).toBe(0)
    expect(cli(['--data-dir', d, 'repo', 'add', empty]).status).toBe(0)
    const refused = cli(['--data-dir', d, 'docs', empty, '--out', tmpDir()])
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('SNAPSHOT_UNAVAILABLE')
  })

  it('FR5706 takes its answers from the query tools: the renderer holds no SQL and runs no repository code', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'query', 'docs.ts'), 'utf8')
    expect(source).not.toMatch(/\.prepare\(|\.exec\(|spawn|execFile|better-sqlite3/)
    expect(source).toContain('snapshot_id: snap.id')
  })
})
