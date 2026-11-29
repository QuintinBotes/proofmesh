import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { chromium, type Browser, type Page } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cli, indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'
import { mcpClient } from './mcp-client.js'

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim()
const edgeRows = (s: string) => s.split('\n').filter(l => /^  n\w+ (?:-->|-\.->)\|/.test(l))
const nodeRows = (s: string) => s.split('\n').filter(l => /^  n\w+\["/.test(l))

describe('FR2100 FR2101 FR2102 FR2104 FR2105 FR2106 FR2107 query diagrams', () => {
  let index: Awaited<ReturnType<typeof indexedRepo>>, browser: Browser, page: Page, client: Awaited<ReturnType<typeof mcpClient>>
  let entry: string, leaf: string, middle: string
  const files = {
    'src/leaf.ts': 'export function leaf() { return 1 }',
    'src/middle.ts': 'import { leaf } from "./leaf"\nexport function middle() { return leaf() }',
    'src/entry.ts': 'import { middle } from "./middle"\nexport function entry(dynamic: any) { dynamic.unknown(); return middle() }',
    'src/deep/a/many.ts': 'import { leaf } from "../../leaf"\n' + Array.from({ length: 37 }, (_, i) => `export function caller${i}() { return leaf() }`).join('\n'),
    'test/entry.test.ts': 'import { entry } from "../src/entry"\nexport function entryTest() { return entry({}) }',
    'src/literal & "brackets"[x]|y.ts': 'export function isolated() {}',
  }
  beforeAll(async () => {
    index = await indexedRepo(files)
    const named = (name: string) => withSnapshot(index.dataDir, db => db.prepare('select id from symbol where name=?').pluck().get(name) as string)
    entry = named('entry'); middle = named('middle'); leaf = named('leaf')
    client = await mcpClient(index.dataDir, '--tools', 'extra')
    browser = await chromium.launch()
    page = await browser.newPage()
    await page.addScriptTag({ path: path.join(ROOT, 'node_modules/mermaid/dist/mermaid.min.js') })
  })
  afterAll(async () => { await browser?.close(); await client?.close() })
  const parse = async (text: string) => {
    if (text.startsWith('//')) {
      const dot = spawnSync('dot', ['-Tdot'], { input: text, encoding: 'utf8' })
      if ((dot.error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') expect(dot.status, dot.stderr).toBe(0)
    } else {
      const type = await page.evaluate(async t => (await (window as unknown as { mermaid: { parse(s: string): Promise<{ diagramType: string }> } }).mermaid.parse(t)).diagramType, text)
      expect(type).toMatch(/flowchart|sequence/)
    }
  }
  const exportText = async (name: string, args: Record<string, unknown>, format = 'mermaid', extra = {}) => {
    const query = { tool: name, input: args }
    const response = await client.callTool({ name: 'export_graph', arguments: { query, format, ...extra } })
    expect(response.isError, JSON.stringify(response.content)).toBeFalsy()
    const text = (response.structuredContent as { data: { diagram: string } }).data.diagram
    await parse(text)
    return text
  }

  it('FR2100 FR2101 FR2104 FR2105 FR2106 one trace through both entry points preserves the ordered hops and unresolved boundary', async () => {
    const query = { tool: 'trace_paths', input: { source_id: entry, target_id: leaf } }
    for (const format of ['mermaid', 'dot', 'mermaid-sequence']) {
      const s = await exportText(query.tool, query.input, format)
      expect(cli(['--data-dir', index.dataDir, 'export', index.repoId, '--format', format, '--query', JSON.stringify(query)]).stdout).toBe(s)
      expect(s.split('\n')[0]).toContain(`snapshot ${index.snapshotId} commit unknown tool trace_paths`)
      expect(s).toContain('untyped_receiver')
      expect(s).toContain('src/middle.ts')
      if (format === 'mermaid') {
        expect(nodeRows(s)).toHaveLength(4)
        expect(edgeRows(s)).toHaveLength(3)
        expect(s).toContain('stroke-dasharray:1 3')
      }
      if (format === 'dot') expect(s).toContain('style=dotted')
      if (format === 'mermaid-sequence') {
        const messages = s.split('\n').filter(l => l.includes('->>'))
        expect(messages).toHaveLength(2)
        expect(messages[0]!.split('->>')[1]!.split(':')[0]).toBe(messages[1]!.trim().split('->>')[0])
        expect(s).toContain('--x')
      }
    }
  })

  it('FR2101 drawings keep literal path punctuation and inferred hops parse in both Mermaid formats and DOT', async () => {
    const path = 'src/literal & "brackets"[x]|y.ts'
    const text = await exportText('get_relationships', { path, direction: 'out' })
    expect(nodeRows(text)).toHaveLength(1)
    expect(text).toContain('#34;')
    const { projectAnswer, renderDiagram } = await import('../src/query/diagram.js')
    const graph = projectAnswer('trace_paths', {
      nodes: { a: { name: 'sender', path, key: 'one' }, b: { name: 'receiver', path, key: 'two' } },
      relationships: { e: { type: 'calls', basis: 'inferred' } }, paths: [{ nodes: ['a', 'b'], assertions: ['e'] }],
      conclusion: 'path_found', boundaries: [],
    }, [], () => { throw Error('unknown endpoint') }, new Map())
    for (const format of ['mermaid', 'mermaid-sequence', 'dot'] as const) {
      const s = renderDiagram(graph, { tool: 'trace_paths', format, direction: 'LR', maxNodes: 40, snapshot: index.snapshotId, commit: null, truncated: false })
      await parse(s)
      expect(s).toContain({ mermaid: 'stroke-dasharray:6 4', 'mermaid-sequence': '-->>', dot: 'style=dashed' }[format])
    }
  })

  it('FR2100 FR2102 a 40-node impact diagram fits 6 KB; deepest directories collapse within a smaller budget', async () => {
    const args = { subject_ids: [leaf], types: ['calls'], limits: { max_depth: 2 } }
    const all = await exportText('analyze_impact', args)
    expect(nodeRows(all)).toHaveLength(40)
    expect(edgeRows(all)).toHaveLength(39)
    expect(Buffer.byteLength(all)).toBeLessThan(6000)
    const small = await exportText('analyze_impact', args, 'mermaid', { max_nodes: 4 })
    expect(nodeRows(small)).toHaveLength(4)
    expect(small).toContain('collapsed src/deep/a')
    expect(small).toContain('subgraph ')
    expect(small).toContain('37 nodes')
    const dot = await exportText('analyze_impact', args, 'dot', { max_nodes: 4 })
    expect(dot).toContain('subgraph cluster_')
    const tests = await exportText('find_tests', { subject_ids: [leaf] })
    expect(tests).toContain('entryTest')
    const rel = await exportText('get_relationships', { subject_id: middle, direction: 'out' })
    expect(nodeRows(rel)).toHaveLength(2)
    expect(edgeRows(rel)).toHaveLength(1)
  })

  it('FR2100 exporting completeness reads indexed revisions and never starts a missing index job', async () => {
    git(index.repo, 'init', '-q'); git(index.repo, 'add', '.'); git(index.repo, 'commit', '-qm', 'base')
    const base = git(index.repo, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(index.repo, 'src/middle.ts'), files['src/middle.ts'].replace('return leaf()', 'return leaf() + 2'))
    git(index.repo, 'add', '.'); git(index.repo, 'commit', '-qm', 'head')
    const head = git(index.repo, 'rev-parse', 'HEAD')
    const jobs = () => tool(index.dataDir, 'workspace_status', {}).data.jobs
    const before = jobs()
    const attempt = await client.callTool({ name: 'export_graph', arguments: { query: { tool: 'impact_completeness', input: { base, head } }, format: 'dot' } })
    expect(attempt.isError).toBe(true)
    expect(JSON.stringify(attempt.content)).toContain('Index both revisions')
    expect(jobs()).toEqual(before)
    for (const rev of [base, head]) expect(cli(['--data-dir', index.dataDir, 'index', index.repoId, '--rev', rev]).status).toBe(0)
    const s = await exportText('impact_completeness', { base, head, depth: 2 })
    expect(s).toContain('middle')
    expect(s).toContain('calls')
    expect(s).toContain('base snap_')
    const pinned = await exportText('get_relationships', { repository_id: index.repoId, snapshot_id: index.snapshotId, subject_id: entry }, 'dot')
    expect(pinned.split('\n')[0]).toContain(index.snapshotId)
  })

  it('FR2100 FR2107 rejects whole snapshots over MCP, invalid wrapped queries, and byte budgets too small for an answer', async () => {
    for (const [format, args, message] of [
      ['csv', {}, 'proofmesh export'], ['mermaid', { unsafe_option: true }, 'invalid trace_paths query'],
    ] as const) {
      const response = await client.callTool({ name: 'export_graph', arguments: { format, query: { tool: 'trace_paths', input: args } } })
      expect(response.isError).toBe(true)
      expect(JSON.stringify(response.content)).toContain(message)
    }
    expect(() => tool(index.dataDir, 'export_graph', { snapshot_id: index.snapshotId, format: 'dot', query: { tool: 'get_relationships', input: { subject_id: entry } }, limits: { max_bytes: 32 } })).toThrow(/max_bytes/)
  })
})
