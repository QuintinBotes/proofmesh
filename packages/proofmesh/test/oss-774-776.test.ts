import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isTestPath } from '../src/query/tests.js'
import { cli, indexedRepo, tool, withSnapshot } from './helpers.js'

describe('FR8260 FR8261 FR8265 a file named like a test with a prefixed suffix is test code (#774)', () => {
  it('FR8260 *.integration-test.ts, *-test.ts and *.e2e-spec.js are test paths; names that only end in the letters are not', () => {
    for (const p of ['src/add.integration-test.ts', 'src/a-test.ts', 'src/a.e2e-spec.js', 'src/a.test.ts', 'src/a.spec.mts']) expect(isTestPath(p), p).toBe(true)
    for (const p of ['src/contest.ts', 'src/latest.ts', 'src/add.ts', 'src/testing.ts']) expect(isTestPath(p), p).toBe(false)
  })

  it('FR8261 find_tests lists a test that only a .integration-test.ts file calls, and include_tests false leaves its symbols out', async () => {
    const { dataDir } = await indexedRepo({
      'src/add.ts': 'export function add(a: number, b: number) { return a + b; }\n',
      'src/add.integration-test.ts': 'import { add } from "./add";\nexport function check() { return add(1, 2); }\n',
      'src/add.test.ts': 'import { add } from "./add";\nexport function check2() { return add(1, 2); }\n',
    })
    const tests = (tool(dataDir, 'find_tests', { paths: ['src/add.ts'] }).data as any).tests as Array<{ name: string; path: string }>
    expect(tests.map((t) => `${t.name} ${t.path}`).sort()).toEqual(['check src/add.integration-test.ts', 'check2 src/add.test.ts'])
    expect((tool(dataDir, 'find_symbols', { text: 'check', include_tests: false }).data as any).symbols).toEqual([])
  }, 120000)
})

describe('FR8262 a failed file flagged generated is listed by workspace_status (#775)', () => {
  it('FR8262 index exits 0, and status names the file under failed_files with generated true', async () => {
    const { repo, dataDir } = await indexedRepo({
      '.github/workflows/x.lock.yml': `name: x\non: push\njobs:\n  a:\n    runs-on: x\n    env:\n      ${'k'.repeat(1100)}: v\n`,
      'b.cs': 'class B {}\n',
      '.gitattributes': '.github/workflows/*.lock.yml linguist-generated=true\n',
    })
    const re = cli(['--data-dir', dataDir, 'index', repo])
    expect(re.status, re.stderr).toBe(0)
    const env = tool(dataDir, 'workspace_status', {})
    expect((env.data as any).failed_files).toEqual([{ path: '.github/workflows/x.lock.yml', reason: expect.any(String), generated: true }])
    const st = cli(['--data-dir', dataDir, 'status', repo])
    expect(st.status, st.stderr).toBe(0)
  }, 120000)
})

describe('FR8263 FR8264 a raw string holding U+2028 or U+2029 does not stall the metrics process (#776)', () => {
  it('FR8263 the file is measured, and the index does not wait out the silence limit', async () => {
    const t0 = Date.now()
    const a = (c: string) => `class A\n{\n    string s = """\n        ["${c}"]\n        """;\n    int F(int a) { if (a > 1) return 1; return 2; }\n}\n`
    const { dataDir } = await indexedRepo({ 'a.cs': a('\u2029'), 'c.cs': a('\u2028').replace('class A', 'class C'), 'b.cs': 'class B { int G(int a) { return a; } }\n' })
    expect(Date.now() - t0).toBeLessThan(40000)
    const rows = withSnapshot(dataDir, (db) => db.prepare("select f.path, s.name, s.cyclomatic from symbol s join file f on f.id = s.file_id where s.name in ('F', 'G') order by f.path").all())
    expect(rows).toEqual([{ path: 'a.cs', name: 'F', cyclomatic: 2 }, { path: 'b.cs', name: 'G', cyclomatic: 1 }, { path: 'c.cs', name: 'F', cyclomatic: 2 }])
  }, 120000)

  it('FR8264 the syntax adapter escapes the separators in what it sends, so the host reads one line per answer', () => {
    const entry = fileURLToPath(import.meta.resolve('@proofmesh/adapter-syntax/metrics'))
    const out = execFileSync('node', [entry], { input: JSON.stringify({ path: 'a\u2029b.cs', language: 'csharp', text: 'class A { int F() { return 1; } }', spans: [] }).replace(/\u2029/g, '\\u2029') + '\n', encoding: 'utf8' })
    expect(out).not.toMatch(/[\u2028\u2029]/)
    expect(out.trimEnd().split('\n')).toHaveLength(1)
    expect(JSON.parse(out).path).toBe('a\u2029b.cs')
  }, 60000)
})
