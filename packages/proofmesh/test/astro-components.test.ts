import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, evidenceSlice, fixtureRepo, indexedDataDir, rows, symbolId, tmpDir, withSnapshot } from './helpers.js'
import { mcpClient } from './mcp-client.js'
import type { GetRelationshipsData } from '../src/core/generated.js'

describe('FR3031 Astro frontmatter and template components', () => {
  let data: Awaited<ReturnType<typeof indexedDataDir>>
  beforeAll(async () => {
    const repo = tmpDir()
    fs.cpSync(fixtureRepo('ts-astro'), repo, { recursive: true })
    // Exercise byte offsets across a BOM, CRLF and a non-BMP character on the caller line.
    const page = path.join(repo, 'src/Page.astro')
    fs.writeFileSync(page, '\uFEFF' + fs.readFileSync(page, 'utf8').replaceAll('\n', '\r\n'))
    expect(fs.existsSync(path.join(repo, 'node_modules'))).toBe(false)
    data = await indexedDataDir(repo)
  })

  it('indexes frontmatter and isolates an unclosed fence in CLI status', () => {
    const status = cli(['--data-dir', data.dataDir, 'status', data.repoId, '--json'])
    expect(status.status, status.stderr).toBe(0)
    expect(JSON.parse(status.stdout).data.languages).toContainEqual(expect.objectContaining({
      language: 'Astro', tier: 'precise:typescript', tiers: [{ tier: 'precise:typescript', files: 3 }, { tier: 'syntax', files: 1 }],
    }))
    withSnapshot(data.dataDir, db => {
      expect(db.prepare("select disposition_detail from file where path='src/Broken.astro'").pluck().get()).toBe('adapter_failed:typescript:unclosed_frontmatter')
      expect(db.prepare("select signature from symbol where qualified_name='src/Page:Page' and kind='class'").pluck().get()).toBe('astro component')
      expect(rows(db, 'calls', 'references')).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'calls', from: 'src/Page:Page', to: 'src/model:headline', path: 'src/Page.astro', line: 5 }),
        expect.objectContaining({ type: 'references', from: 'src/Page:heading', to: 'src/Page:title', path: 'src/Page.astro', line: 8 }),
      ]))
      expect(db.prepare("select src.path, dst.path from assertion a join file src on src.id=a.source_id join file dst on dst.id=a.target_id where a.type='imports' and dst.path like '%.astro'").raw().all()).toEqual(expect.arrayContaining([
        ['src/entry.ts', 'src/Page.astro'], ['src/Page.astro', 'src/Card.astro'], ['src/Card.astro', 'src/Badge.astro'],
      ]))
      const renders = db.prepare(`select f.path, e.start_line as line, e.id, s.name as target, json_extract(a.detail, '$.why') as why
        from assertion a join assertion_evidence ae on ae.assertion_id=a.id join evidence e on e.id=ae.evidence_id
        join file f on f.id=e.file_id left join symbol s on s.id=a.target_id where a.type='renders' order by f.path, e.start_byte`).all() as
        Array<{ path: string; line: number; id: string; target: string | null; why: string | null }>
      expect(renders.map(r => [r.path, r.line, evidenceSlice(data.dataDir, db, r.id), r.target ?? r.why])).toEqual([
        ['src/Card.astro', 4, 'Badge', 'Badge'],
        ['src/Page.astro', 10, 'Card', 'Card'], ['src/Page.astro', 11, 'UI.Badge', 'Badge'],
        ['src/Page.astro', 12, 'Dynamic', 'dynamic_component'], ['src/Page.astro', 13, 'Missing', 'unbound_component'],
        ['src/Page.astro', 14, 'Card', 'template_local'], ['src/Page.astro', 15, 'Card', 'Card'],
        ['src/Page.astro', 18, 'Alias', 'Card'], ['src/Page.astro', 19, 'Card', 'Card'],
      ])
    })
  })

  it('serves each hop of the nested render chain through MCP', async () => {
    const client = await mcpClient(data.dataDir)
    try {
      for (const [source, target] of [['src/Page:Page','Card'], ['src/Card:Card','Badge']] as const) {
        const answer = await client.callTool({ name: 'get_relationships', arguments: {
          subject_id: symbolId(data.dataDir, source), direction: 'out', types: ['renders'], envelope: 'compact',
        } })
        expect(answer.isError).toBeFalsy()
        const { data: result } = answer.structuredContent as { data: GetRelationshipsData }
        expect(result.relationships).toContainEqual(expect.objectContaining({ type: 'renders', other: expect.objectContaining({ name: target }), resolution: 'resolved' }))
      }
    } finally { await client.close() }
  })
})
