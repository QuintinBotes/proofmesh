import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, expectedFor, fixtureRepo, indexedDataDir, tmpDir, tool } from './helpers.js'
import { mcpClient } from './mcp-client.js'
import type { CheckBoundariesData } from '../src/core/generated.js'

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], { encoding: 'utf8' }).trim()
const root = tmpDir(), repo = path.join(root, 'shop'), policy = path.join(repo, '.proofmesh/boundaries.yaml')
const spec = (areas: object, rules: object[]) => JSON.stringify({ schema_version: '0.1', areas, rules }, null, 2)
let index: Awaited<ReturnType<typeof indexedDataDir>>, base: string, source: string
const run = (...args: string[]) => cli(['--data-dir', index.dataDir, ...args])
const check = (...flags: string[]) => run('check', index.repoId, ...flags)
const register = (arg?: string) => run('repo', 'boundaries', index.repoId, ...(arg ? [arg] : []))
const ask = (args = {}) => tool(index.dataDir, 'check_boundaries', args).data as unknown as CheckBoundariesData

describe('FR2120 FR2121 FR2122 FR2123 FR2124 FR2125 FR2126 FR2127 FR10870 architecture rules', () => {
  beforeAll(async () => {
    fs.cpSync(fixtureRepo('boundaries'), repo, { recursive: true })
    source = fs.readFileSync(policy, 'utf8')
    fs.writeFileSync(path.join(repo, 'src/driver.ts'), "import 'boundary-driver/client'\n")
    git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
    base = git(repo, 'rev-parse', 'HEAD')
    index = await indexedDataDir(repo)
  })

  it('finds exactly the three hand-reviewed sites under the default YAML policy', () => {
    const res = check('--json')
    expect(res.status, res.stderr).toBe(1)
    const data = JSON.parse(res.stdout) as CheckBoundariesData
    expect(data.violations.map(v => [v.path, v.line, v.type, v.basis])).toEqual(expectedFor('boundaries'))
    for (const v of data.violations) {
      expect(v.rule_line).toBe(12)
      expect(v.from.key).toBeTruthy(); expect(v.to.key).toBeTruthy()
      const evidence = tool(index.dataDir, 'read_evidence', { evidence_ids: [v.evidence_id] })
      expect(evidence.data.evidence).toMatchObject([{ path: v.path, start_line: v.line }])
    }
    expect(JSON.parse(check('--observed-only', '--json').stdout)).toMatchObject({ total: 2, inferred_omitted: 1 })
  })

  it('pages MCP results on one rules hash, and identifies a proposed dependency with its rule line', async () => {
    const client = await mcpClient(index.dataDir, '--tools', 'extra')
    try {
      const call = async (args: Record<string, unknown>) => client.callTool({ name: 'check_boundaries', arguments: args })
      const denied = await call({ from: 'src/domain/new.ts', to: 'src/infra/database.ts', envelope: 'compact' })
      expect(denied.structuredContent).toMatchObject({ data: { status: 'denied', rules: [{ name: 'domain-storage', line: 12 }] } })
      expect(ask({ from: 'src/infra/new.ts', to: 'src/domain/order.ts' }).status).toBe('allowed')
      const first = await call({ limits: { max_rows: 1 }, envelope: 'compact' })
      const cursor = (first.structuredContent as { completion: { next_cursor: string } }).completion.next_cursor
      const second = await call({ cursor, envelope: 'lean' })
      expect(second.content).toMatchObject([{ text: expect.stringContaining('py/domain.py:1') }])
      fs.writeFileSync(policy, source + '\n# a revised policy\n')
      const stale = await call({ cursor, envelope: 'compact' })
      expect(stale.isError).toBe(true)
      // A policy-only change must not invalidate the sealed code snapshot.
      expect(run('index', index.repoId).stdout).toContain(index.snapshotId)
    } finally { fs.writeFileSync(policy, source); await client.close() }
  })

  it('validates registered JSON and YAML, rejects overlapping areas, and clears back to the repository policy', () => {
    const file = path.join(root, 'rules.json')
    fs.writeFileSync(file, spec({ api: 'api/**' }, [
      { name: 'siblings', from: 'features/*', deny_siblings: true }, { name: 'driver', only: ['api'], may_use: 'package:boundary-driver' },
    ]))
    const res = register(file)
    expect(res.status, res.stderr).toBe(0)
    try {
      expect(register().stdout).toBe(fs.readFileSync(file, 'utf8'))
      expect(ask({ from: 'features/a/x', to: 'features/b/y' }).status).toBe('denied')
      expect(ask({ from: 'features/a/x', to: 'features/a/y' }).status).toBe('allowed')
      expect(ask({ from: 'api/new.ts', to: 'package:boundary-driver' }).status).toBe('allowed')
      expect(ask().violations).toMatchObject([{ rule: 'driver', path: 'src/driver.ts', line: 1, basis: 'observed', to: { key: 'package:boundary-driver' } }])
      fs.writeFileSync(file, spec({ one: 'src/**', two: 'src/domain/**' }, []))
      expect(register(file)).toMatchObject({ status: 2, stderr: expect.stringMatching(/both one and two/) })
      fs.writeFileSync(file, source.replace('deny: [storage]', 'deny: [unknown]'))
      expect(register(file)).toMatchObject({ status: 2, stderr: expect.stringMatching(/:12: unknown area unknown/) })
      fs.writeFileSync(file, spec({ api: 'bad[glob' }, []))
      expect(register(file)).toMatchObject({ status: 2, stderr: expect.stringMatching(/:4: invalid path glob/) })
      expect(ask().total).toBe(1)
    } finally { register('--clear') }
    expect(register().stdout).toBe(source)
    fs.renameSync(policy, policy + '.away')
    try {
      expect(check()).toMatchObject({ status: 2, stderr: expect.stringContaining('repo boundaries') })
      expect(ask().status).toBe('no_rules')
    } finally { fs.renameSync(policy + '.away', policy) }
  })

  it('checks module areas, allow_only, type-only imports, test code and generated files', async () => {
    const file = path.join(root, 'areas.json')
    fs.writeFileSync(file, spec({ go: { modules: ['example.test/shop'] }, api: 'api/**' }, [{ from: 'go', allow_only: ['api'] }]))
    expect(register(file).status).toBe(0)
    try { expect(ask().violations.map(v => v.path)).toEqual(['go/domain.go']) } finally { register('--clear') }
    const extra = path.join(root, 'cases')
    fs.mkdirSync(path.join(extra, 'src/test'), { recursive: true })
    fs.mkdirSync(path.join(extra, '.proofmesh'))
    const cases = path.join(extra, '.proofmesh/boundaries.yaml')
    const write = (options: object) => fs.writeFileSync(cases, spec({ domain: ['src/use.ts','src/test/**','src/generated.ts'], infra: 'src/db.ts' }, [{ from: 'domain', deny: ['infra'], ...options }]))
    const put = (p: string, text: string) => fs.writeFileSync(path.join(extra, p), text)
    put('src/db.ts', 'export interface DB {}\n')
    put('src/use.ts', "import type { DB } from './db'\n")
    put('src/test/sample.ts', "import '../db'\n")
    put('src/generated.ts', "import './db'\n")
    put('.gitattributes', 'src/generated.ts linguist-generated=true\n')
    write({})
    const sample = await indexedDataDir(extra)
    const rows = () => (tool(sample.dataDir, 'check_boundaries', {}).data as unknown as CheckBoundariesData).violations.map(v => v.path)
    expect(rows()).toEqual(['src/use.ts'])
    write({ ignore_type_only: true, include_tests: true })
    expect(rows()).toEqual(['src/test/sample.ts'])
  })

  it('filters new sites by a revision and reports introduced and fixed baseline entries by stable endpoint keys', () => {
    const baseline = path.join(root, 'baseline.json')
    expect(check('--write-baseline', baseline).status).toBe(0)
    expect(check('--baseline', baseline).status).toBe(0)
    fs.writeFileSync(path.join(repo, 'src/domain/new.ts'), "import '../infra/database'\n")
    fs.writeFileSync(path.join(repo, 'src/domain/order.ts'), 'export const quantity = 1\n')
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'replace one forbidden dependency')
    expect(run('index', index.repoId).status).toBe(0)
    const since = check('--since', base, '--json')
    expect(since.status, since.stderr).toBe(1)
    expect(JSON.parse(since.stdout).violations).toMatchObject([{ path: 'src/domain/new.ts', line: 1 }])
    const compared = JSON.parse(check('--baseline', baseline, '--since', base, '--json').stdout)
    expect(compared.violations).toHaveLength(1)
    expect(compared.fixed).toMatchObject([{ from: 'file:src/domain/order.ts' }])
  })
})
