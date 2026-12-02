import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { basisOf } from '../src/query/basis.js'
import { cpuMs, expectedFor, fixtureRepo, indexedDataDir, ROOT, tool, withSnapshot } from './helpers.js'

const EXPECTED = expectedFor('deploy-files')
let indexed: Promise<string> | undefined
const fixture = () => (indexed ??= indexedDataDir(fixtureRepo('deploy-files')).then((r) => r.dataDir))
const DEPLOY_FILES = ['api/Dockerfile', 'worker/Dockerfile', 'compose.yaml', 'deploy/api.yaml', 'deploy/chart/templates/worker.yaml', '.github/workflows/ci.yml', '.gitlab-ci.yml', 'Makefile']

describe('FR2240 FR2241 FR2242 FR2243 FR2244 FR2245 Dockerfiles, Compose files, Kubernetes manifests and CI workflows are symbols linked to the code they run', () => {
  it('SC-001 scenarios 1 to 4: every symbol and row of expected.json, and nothing else from these files', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const marks = DEPLOY_FILES.map(() => '?').join(', ')
      const symbols = db.prepare(`select s.kind, s.qualified_name, s.start_line, s.end_line, s.signature from symbol s join file f on f.id = s.file_id where f.path in (${marks}) and s.kind not in ('env_var') and s.kind <> 'module' order by f.path, s.start_byte`).all(...DEPLOY_FILES) as Array<Record<string, unknown>>
      expect(symbols.map((s) => [s.kind, s.qualified_name, s.start_line, s.end_line, s.signature]).sort()).toEqual([...EXPECTED.symbols].sort())
      const rows = db.prepare(`select a.type, a.origin, a.resolution, a.reason, a.detail, s.qualified_name as src, a.target_kind,
          coalesce(t.qualified_name, 'file:' || tf.path, x.module || ':' || x.name) as dst, e.start_line, ef.path
        from assertion a join symbol s on s.id = a.source_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file ef on ef.id = e.file_id
        left join symbol t on t.id = a.target_id and a.target_kind = 'symbol' left join file tf on tf.id = a.target_id and a.target_kind = 'file' left join external_symbol x on x.id = a.target_id and a.target_kind = 'external'
        where a.type not in ('reads_env', 'defines_env') and ef.path in (${marks})`).all(...DEPLOY_FILES) as Array<{ type: string; origin: string; resolution: string; reason: string | null; detail: string; src: string; dst: string | null; start_line: number; path: string }>
      expect(rows.map((r) => [r.type, r.src, r.dst, r.resolution, r.path, r.start_line, JSON.parse(r.detail).rule]).sort()).toEqual([...EXPECTED.rows].sort())
      // FR2245: every row is inferred, names its rule, and an image matched by name is a contract match.
      for (const r of rows) {
        expect(r.origin).toBe(r.type === 'references' && r.src.includes('Deployment') && r.resolution === 'resolved' ? 'contract_match' : 'configuration_adapter')
        if (r.resolution !== 'unresolved') expect(basisOf(r), `${r.type} ${r.src} -> ${r.dst}`).toBe('inferred')
      }
      const unresolved = rows.find((r) => r.resolution === 'unresolved')!
      expect([unresolved.reason, JSON.parse(unresolved.detail).command]).toEqual(['dependency_missing', './scripts/missing.sh'])
      // FR2244: a build output is mapped back through the tsconfig, a package script and a Make target are named, an exec is followed one level.
      const detail = (src: string, dst: string, line: number) => JSON.parse(rows.find((r) => r.src === src && r.dst === dst && r.start_line === line)!.detail)
      expect(detail('api/Dockerfile:runtime', 'file:api/src/server.ts', 10)).toMatchObject({ command: 'node dist/server.js', output: 'api/dist/server.js' })
      expect(detail('.github/workflows/ci.yml:test', 'file:package.json', 9)).toMatchObject({ command: 'pnpm test', script: 'test' })
      expect(detail('.github/workflows/ci.yml:release', 'file:Makefile', 19)).toMatchObject({ command: 'make images', make_target: 'images' })
      expect(detail('worker/Dockerfile:0', 'file:worker/jobs/main.py', 5)).toMatchObject({ module: 'jobs.main', via: 'worker/start.sh' })
    })
  }, 240000)

  it('FR2241 FR2243 environment and secret names are recorded, their values never are', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const text = JSON.stringify([db.prepare('select signature from symbol').all(), db.prepare('select detail from assertion').all()])
      expect(text).toContain('DATABASE_URL')
      expect(text).toContain('NPM_TOKEN')
      for (const value of ['postgres://db/shop', 'redis://cache', 'secrets.NPM_TOKEN']) expect(text).not.toContain(value)
    })
  }, 240000)

  it('FR2242 scenario 6 and edge cases: a templated manifest and a skipped document leave their files partial, saying why', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const files = db.prepare(`select path, capabilities from file where path in (${DEPLOY_FILES.map(() => '?').join(', ')})`).all(...DEPLOY_FILES) as Array<{ path: string; capabilities: string }>
      for (const f of files) expect(JSON.parse(f.capabilities).symbols, f.path).toBe(f.path in EXPECTED.partial ? 'partial' : 'complete')
    })
  }, 240000)

  it('FR2246 the census lists deploy files under their Linguist language at the syntax tier', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const tiers = db.prepare(`select path, json_extract(capabilities, '$.tier') as tier from file where path in (${DEPLOY_FILES.map(() => '?').join(', ')})`).all(...DEPLOY_FILES) as Array<{ path: string; tier: string }>
      expect(tiers.map((t) => t.tier)).toEqual(DEPLOY_FILES.map(() => 'syntax'))
    })
    const census = tool(d, 'workspace_status', {}).data.languages as Array<{ language: string; tier: string; dispositions: { indexed: number } }>
    expect(census.find((r) => r.language === 'Dockerfile')).toMatchObject({ tier: 'syntax', dispositions: { indexed: 2 } })
    expect(census.find((r) => r.language === 'Makefile')).toMatchObject({ tier: 'syntax', dispositions: { indexed: 1 } })
  }, 240000)

  it('FR2243 scenario 4: analyze_impact on scripts/release.mjs lists the release job at its run: line', async () => {
    const d = await fixture()
    const dependents = tool(d, 'analyze_impact', { paths: ['scripts/release.mjs'] }).data.dependents as Array<{ qualified_name: string; kind: string; line?: number; relationship?: string }>
    expect(dependents.map((x) => [x.kind, x.qualified_name, x.relationship, x.line])).toEqual([['job', '.github/workflows/ci.yml:release', 'runs', 18]])
  }, 240000)

  it('SC-002 scenario 5: deploy-only files are not unused, and the modules deploy files run are entry points', async () => {
    const d = await fixture()
    const unused = (tool(d, 'find_unused', { kinds: ['module'], limits: { max_rows: 200 } }).data.symbols as Array<{ path: string }>).map((r) => r.path)
    expect(unused).toEqual(['api/src/legacy.ts'])
    for (const f of EXPECTED.deploy_only) expect(unused, f).not.toContain(f)
    const entries = (tool(d, 'find_entry_points', { limits: { max_rows: 200 } }).data.entries as Array<{ reason: string; path: string; manifest?: string; target?: string }>).filter((e) => e.reason === 'deploy')
    expect(entries.map((e) => [e.path, e.manifest, e.target])).toEqual(EXPECTED.entry_points)
  }, 240000)

  it('SC-003 reading the fixture\'s deploy files takes under 200 ms', async () => {
    const { deployFacts } = await import('../../../adapters/syntax/src/deploy.js')
    const repo = fixtureRepo('deploy-files')
    const files = new Set(fs.readdirSync(repo, { recursive: true, encoding: 'utf8' }).map((f) => f.split(path.sep).join('/')))
    const read = (p: string) => { try { return fs.readFileSync(path.join(repo, p), 'utf8') } catch { return undefined } }
    let out!: ReturnType<typeof deployFacts>
    const took = cpuMs(() => { out = deployFacts(DEPLOY_FILES, { files, read, scripts: () => new Set(['test']), fromOutput: () => undefined, partial: () => {}, fail: (f, e) => { throw new Error(`${f}: ${String(e)}`) } }) })
    expect(took).toBeLessThan(200)
    expect(out.symbols).toHaveLength(EXPECTED.symbols.length)
  })

  it('FR2247 FR2248 the readers run nothing and fetch nothing, and read YAML with the OpenAPI reader', () => {
    const source = fs.readFileSync(path.join(ROOT, 'adapters', 'syntax', 'src', 'deploy.ts'), 'utf8')
    expect(source).toMatch(/import \{ parseYaml, type DocNode \} from '\.\/openapi\.js'/)
    for (const word of ['child_process', 'node:net', 'node:http', 'fetch(', 'spawn', 'execSync', 'execFile']) expect(source).not.toContain(word)
  })
})
