// Environment variables as symbols (#251): fixtures/env-vars, FR2260 to FR2267.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { blockNames, reads } from '../src/indexer/env-vars.js'
import { treeFreshness } from '../src/query/tools.js'
import { cli, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

const FIXTURE = path.join(ROOT, 'fixtures', 'env-vars')
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'expected.json'), 'utf8')) as {
  reads: Array<{ path: string; line: number; from: string; name: string; via?: string }>; dynamic: Array<{ path: string; line: number; from: string; expression: string }>
  definitions: Array<{ path: string; line: number; name: string; form: string }>; undefined_in_repository: string[]; unread: string[]; planted: string[]
}

let d: string, repo: string, indexOutput: string
const envId = (name: string) => withSnapshot(d, (db) => (db.prepare("select id from symbol where kind = 'env_var' and name = ?").get(name) as { id: string }).id)

beforeAll(() => {
  repo = fs.realpathSync(tmpDir('pm-env-vars-'))
  fs.cpSync(path.join(FIXTURE, 'repo'), repo, { recursive: true })
  fs.copyFileSync(path.join(FIXTURE, 'dotenv', 'env.example'), path.join(repo, '.env.example'))
  fs.copyFileSync(path.join(FIXTURE, 'dotenv', 'env'), path.join(repo, '.env'))
  // A git-ignored .env is never captured.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env.local\n')
  fs.writeFileSync(path.join(repo, '.env.local'), 'PRIVATE_ONLY=planted-ignored-local-9e21\n')
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0)
  d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  indexOutput = r.stdout + r.stderr
}, 240000)

type Row = { type: string; resolution: string; reason: string | null; origin: string; src: string; name: string | null; path: string; line: number; detail: string | null; tier: string | null }
const rowsOf = (type: string) => withSnapshot(d, (db) => db.prepare(`select a.type, a.resolution, a.reason, a.origin, coalesce(s.qualified_name, sf.path) as src, t.name, f.path, e.start_line as line, a.detail, json_extract(f.capabilities, '$.tier') as tier
  from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
  left join symbol s on s.id = a.source_id left join file sf on sf.id = a.source_id left join symbol t on t.id = a.target_id where a.type = ? order by f.path, e.start_byte`).all(type) as Row[])
const byPlace = <T extends { path: string; line: number; name?: string | null }>(a: T, b: T) => a.path.localeCompare(b.path) || a.line - b.line || String(a.name).localeCompare(String(b.name))

describe('FR2260 FR2261 SC-001 scenario 1: every literal read, from its enclosing symbol, to one env_var symbol per name', () => {
  it('reads in TypeScript, Python and C# (precise) and Go (syntax) are each a reads_env row at the read line, as expected.json says', () => {
    const got = rowsOf('reads_env').filter((r) => r.resolution === 'resolved').map((r) => ({ path: r.path, line: r.line, from: r.src, name: r.name!, ...(r.detail ? JSON.parse(r.detail) : {}) }))
    expect(got.sort(byPlace)).toEqual([...EXPECTED.reads].sort(byPlace))
  })

  it('rows in the precise tiers are observed, and DATABASE_URL is one symbol read in all four languages', () => {
    const r = tool(d, 'get_relationships', { subject_id: envId('DATABASE_URL'), direction: 'in', types: ['reads_env'], limits: { max_rows: 50 } })
    const rel = r.data.relationships as Array<{ basis: string; site: { path: string } }>
    expect(new Set(rel.map((x) => x.site.path.split('.').pop()))).toEqual(new Set(['go', 'cs', 'ts', 'py']))
    expect(rowsOf('reads_env').filter((x) => x.tier?.startsWith('precise:') && x.resolution === 'resolved').every((x) => x.origin === 'syntax' || x.origin === 'semantic_resolver')).toBe(true)
    expect(rel.every((x) => x.basis === 'observed')).toBe(true)
    expect(withSnapshot(d, (db) => (db.prepare("select count(*) as n from symbol where kind = 'env_var' and name = 'DATABASE_URL'").get() as { n: number }).n)).toBe(1)
  })

  it('cites each variable at its first definition, else its first read', () => {
    const at = (name: string) => withSnapshot(d, (db) => db.prepare("select f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind = 'env_var' and s.name = ?").get(name))
    expect(at('DATABASE_URL')).toEqual({ path: '.env', line: 1 })
    expect(at('ONLY_IN_PYTHON')).toEqual({ path: 'src/settings.py', line: 13 })
  })

  it('a read in a comment, a line inside a quoted value, a word inside a quoted Dockerfile value and a git-ignored .env name nothing', () => {
    const names = withSnapshot(d, (db) => (db.prepare("select name from symbol where kind = 'env_var' order by name").all() as Array<{ name: string }>).map((s) => s.name))
    for (const n of ['COMMENTED_OUT', 'NOT_A_NAME', 'LEVEL', 'PRIVATE_ONLY']) expect(names).not.toContain(n)
    expect(names).toEqual([...new Set([...EXPECTED.reads, ...EXPECTED.definitions].map((x) => x.name))].sort())
  })

  it('FR2261 the syntax tier reads the standard library forms of Java, Ruby, PHP and Rust', () => {
    const names = (file: string, lang: string, text: string) => reads(file, lang, text).map((r) => [r.name, r.site.line, !!r.dynamic])
    expect(names('A.java', 'java', 'class A {\n  String u = System.getenv("DATABASE_URL");\n  Map<String, String> all = System.getenv();\n}')).toEqual([['DATABASE_URL', 2, false]])
    expect(names('a.rb', 'ruby', "url = ENV['DATABASE_URL']\nkey = ENV.fetch(\"API_KEY\", nil)\n# ENV['IN_COMMENT']")).toEqual([['DATABASE_URL', 1, false], ['API_KEY', 2, false]])
    expect(names('a.php', 'php', "<?php\n$u = getenv('DATABASE_URL');\n$k = $_ENV[\"API_KEY\"];\n$x = $obj->getenv('NOT_ENV');")).toEqual([['DATABASE_URL', 2, false], ['API_KEY', 3, false]])
    expect(names('a.rs', 'rust', 'let u = std::env::var("DATABASE_URL");\nlet k = env::var_os(name);\nconst V: &str = env!("CARGO_PKG_VERSION");')).toEqual([['DATABASE_URL', 1, false], ['name', 2, true], ['CARGO_PKG_VERSION', 3, false]])
  })
})

describe('FR2262 FR2263 SC-001 SC-002 scenario 3: every definer is a defines_env row from its file at its line, and no value is stored', () => {
  it('.env files, Compose, a workflow, Kubernetes, a Dockerfile and a Terraform Lambda define the variables expected.json lists', () => {
    const got = rowsOf('defines_env').map((r) => ({ path: r.path, line: r.line, name: r.name!, form: JSON.parse(r.detail!).form as string, from: r.src }))
    expect(got.every((r) => r.from === r.path)).toBe(true)
    expect(got.map(({ from: _f, ...r }) => r).sort(byPlace)).toEqual([...EXPECTED.definitions].sort(byPlace))
  })

  it('a hosting resource in a Pulumi program and an ECS container list define their variables too', () => {
    const block = 'new aws.lambda.Function("api", {\n  environment: { variables: { DATABASE_URL: url, "QUEUE": queue } },\n})'
    expect(blockNames(block).map((n) => n.name).sort()).toEqual(['DATABASE_URL', 'QUEUE'])
    expect(blockNames('container_definitions = jsonencode([{\n  environment = [{ name = "API_KEY", value = "x" }]\n}])').map((n) => n.name)).toEqual(['API_KEY'])
  })

  it('no planted value is in the data directory, the sealed snapshot, a bundle with source, or the index output', () => {
    const out = path.join(tmpDir('pm-env-bundle-'), 'env.pmb')
    const queries = ['DATABASE_URL', 'CACHE_TTL', 'API_KEY'].flatMap((n) => ['--query', JSON.stringify({ tool: 'get_relationships', input: { subject_id: envId(n) } })])
    const b = cli(['--data-dir', d, 'bundle', 'export', repo, '--out', out, ...queries, '--include-source'])
    expect(b.status, b.stderr).toBe(0)
    const answers = JSON.stringify(['DATABASE_URL', 'CACHE_TTL', 'API_KEY', 'LOG_LEVEL', 'MULTI'].map((n) => tool(d, 'get_relationships', { subject_id: envId(n) })))
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]))
    const texts = [...files(d), ...files(out)].map((f) => fs.readFileSync(f).toString('latin1'))
    expect(texts.length).toBeGreaterThan(10)
    for (const value of EXPECTED.planted) {
      expect(texts.some((t) => t.includes(value)), value).toBe(false)
      expect(indexOutput.includes(value) || answers.includes(value), value).toBe(false)
    }
  })

  it('the snapshot is current for the working tree, and a new name in .env.example makes it stale', () => {
    const fresh = () => withSnapshot(d, (db) => treeFreshness(db, d, repo))
    expect(fresh()).toEqual({ current: true, changed: [] })
    const file = path.join(repo, '.env.example'), before = fs.readFileSync(file)
    fs.appendFileSync(file, 'NEW_ONE=\n')
    try { expect(fresh()).toEqual({ current: false, changed: [{ path: '.env.example', change: 'modified' }] }) } finally { fs.writeFileSync(file, before) }
  })
})

describe('FR2264 scenarios 2 and 4: find_symbols lists every variable with its readers, get_relationships answers readers and definers with the flags', () => {
  it('find_symbols with kinds env_var and no text lists every variable with its reader and definition counts', () => {
    const syms = tool(d, 'find_symbols', { kinds: ['env_var'], limits: { max_rows: 50 } }).data.symbols as Array<{ name: string; readers: number; defined: number; undefined_in_repository: boolean; unread: boolean }>
    const by = Object.fromEntries(syms.map((s) => [s.name, s]))
    expect(Object.keys(by).length).toBe(10)
    expect(() => tool(d, 'find_symbols', {})).toThrow(/give text, or kinds/)
    expect(by.DATABASE_URL).toMatchObject({ readers: 5, defined: 7, undefined_in_repository: false, unread: false })
    expect(syms.filter((s) => s.undefined_in_repository).map((s) => s.name)).toEqual(EXPECTED.undefined_in_repository)
    expect(syms.filter((s) => s.unread).map((s) => s.name).sort()).toEqual(EXPECTED.unread)
    expect((tool(d, 'find_symbols', { kinds: ['env_var'], text: 'ONLY', envelope: 'lean' }) as unknown as { text: string }).text).toContain('ONLY_IN_PYTHON src/settings.py:13 env_var readers=1 defined=0 undefined_in_repository')
  })

  it('get_relationships on DATABASE_URL lists its readers and definers by default, with totals', () => {
    const r = tool(d, 'get_relationships', { subject_id: envId('DATABASE_URL'), limits: { max_rows: 50 } })
    const rel = r.data.relationships as Array<{ type: string; direction: string }>
    expect(rel.filter((x) => x.type === 'reads_env').length).toBe(5)
    expect(rel.filter((x) => x.type === 'defines_env').length).toBe(7)
    expect(r.data.env_var).toEqual({ reads: 5, readers: 5, defined: 7, undefined_in_repository: false, unread: false })
    expect((r.data.totals as { in: number }).in).toBe(12)
  })

  it('a variable read and defined nowhere is undefined_in_repository with defined 0; one defined and never read is unread', () => {
    const only = tool(d, 'get_relationships', { subject_id: envId('ONLY_IN_PYTHON') })
    expect(only.data.env_var).toMatchObject({ defined: 0, undefined_in_repository: true, unread: false })
    expect(only.limitations.join(' ')).toMatch(/ONLY_IN_PYTHON is read at 1 site by 1 symbol and defined at 0 places in the repository; it is undefined_in_repository/)
    expect(tool(d, 'get_relationships', { subject_id: envId('UNUSED_FLAG') }).data.env_var).toMatchObject({ reads: 0, defined: 1, unread: true })
  })
})

describe('FR2265 analyze_impact on an env_var lists its readers and what reaches them', () => {
  it('CACHE_TTL reaches the function that calls the env() wrapper, and DATABASE_URL every reader', () => {
    const dependents = (name: string) => (tool(d, 'analyze_impact', { subject_ids: [envId(name)] }).data.dependents as Array<{ qualified_name: string }>).map((x) => x.qualified_name)
    expect(dependents('CACHE_TTL')).toContain('src/config:cacheTtl')
    expect(dependents('DATABASE_URL')).toEqual(expect.arrayContaining(['src/config:databaseUrl', 'src/config:logging', 'Api.Settings.DatabaseUrl', 'src/settings:database_url', 'cmd/server/main:databaseURL']))
  })

  it('plan_rename on DATABASE_URL lists every definer with every read', () => {
    const sites = (tool(d, 'plan_rename', { subject_id: envId('DATABASE_URL'), new_name: 'DB_URL' }).data.sites as Array<{ path: string; line: number; kind: string; basis: string }>).filter((s) => s.basis === 'observed')
    const at = (kinds: string[]) => sites.filter((s) => kinds.includes(s.kind)).map((s) => `${s.path}:${s.line}`).sort()
    expect(at(['declaration', 'definition'])).toEqual(EXPECTED.definitions.filter((x) => x.name === 'DATABASE_URL').map((x) => `${x.path}:${x.line}`).sort())
    expect(at(['reference'])).toEqual(EXPECTED.reads.filter((x) => x.name === 'DATABASE_URL').map((x) => `${x.path}:${x.line}`).sort())
  })
})

describe('FR2266 scenarios 5 and 6: a dynamic read is an unresolved dynamic_name boundary, and a one-level wrapper is read at its calls', () => {
  it('process.env[key] is unresolved dynamic_name, counted in workspace_status, whose file\'s variables are incomplete', () => {
    const dyn = rowsOf('reads_env').filter((r) => r.resolution === 'unresolved').map((r) => ({ path: r.path, line: r.line, from: r.src, expression: JSON.parse(r.detail!).expression, reason: r.reason }))
    expect(dyn).toEqual(EXPECTED.dynamic.map((x) => ({ ...x, reason: 'dynamic_name' })))
    const ws = tool(d, 'workspace_status')
    expect(ws.data.env_vars).toEqual({ variables: 10, undefined_in_repository: 1, unread: 4, dynamic_reads: 1, incomplete_files: ['src/config.ts'] })
    expect(ws.unresolved.by_reason.dynamic_name).toBe(1)
    expect(ws.limitations.join(' ')).toMatch(/1 environment variable read names the variable dynamically \(dynamic_name\), so the variables read in src\/config\.ts are incomplete/)
  })

  it('env(\'CACHE_TTL\') reads CACHE_TTL at the call, with detail.via naming the wrapper', () => {
    const r = rowsOf('reads_env').find((x) => x.name === 'CACHE_TTL')!
    expect([r.src, r.path, r.line, JSON.parse(r.detail!)]).toEqual(['src/config:cacheTtl', 'src/config.ts', 15, { via: 'src/config:env' }])
  })
})

describe('FR2267 each requirement of #251 is traced and specified', () => {
  it('FR2267 FR2260 to FR2266 each have a traceability entry naming this test and a MUST line in the specification', () => {
    const items = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')).items as Record<string, string[]>
    const spec = fs.readFileSync(path.join(ROOT, 'specs', '001-proofmesh-foundation', 'spec.md'), 'utf8')
    for (let n = 2260; n <= 2266; n++) {
      expect(items[`FR${n}`], `FR${n}`).toContain('packages/proofmesh/test/env-vars.test.ts')
      expect(spec, `FR${n}`).toMatch(new RegExp(`^- FR${n}: MUST `, 'm'))
    }
  })
})
