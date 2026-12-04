import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, indexedDataDir, tmpDir, tool } from './helpers.js'

const page = (i: number) => `export function renderPage(url: string): string {\n  const parts = url.split('/');\n  const last = parts[parts.length - 1];\n  return \`<div>\${last}</div>\`;\n}\n// ${i}\n`
const twice = 'export function twice(n: number): number { const doubled = n * 2; const again = doubled * 1; return again; }\n'

describe('#1073 find_duplicates when the largest group exceeds the response cap', () => {
  let dataDir: string, repoId: string
  beforeAll(async () => {
    const repo = tmpDir('pm-dupcap-')
    fs.mkdirSync(path.join(repo, 'src/pages'), { recursive: true })
    for (let i = 1; i <= 700; i++) fs.writeFileSync(path.join(repo, `src/pages/route_${i}.ts`), page(i))
    fs.writeFileSync(path.join(repo, 'src/other1.ts'), twice)
    fs.writeFileSync(path.join(repo, 'src/other2.ts'), twice)
    const g = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...a])
    g('init', '-q'); g('add', '.'); g('commit', '-qm', 'one')
    ;({ dataDir, repoId } = await indexedDataDir(repo))
  }, 240000)

  it('FR10824 FR10825 FR10826: the small group and the large one cut to the cap are returned, the cut group is named, and a symbol query pages its members; FR10827 is this entry and the changelog line', () => {
    const first = tool(dataDir, 'find_duplicates', { limits: { max_rows: 10 }, min_tokens: 10 })
    const groups = first.data.groups as Array<{ hash: string; members: number; symbols: Array<{ key: string }> }>
    expect(groups.map((g) => [g.members, g.symbols.length])).toEqual([[700, 10], [2, 2]])
    expect(first.data.total_groups).toBe(2)
    expect(first.completion.stop_reasons).toEqual(['max_rows'])
    expect(first.limitations.join('\n')).toContain(`Group ${groups[0]!.hash} lists 10 of its 700 members`)

    // The default cap answers the groups as well, rather than an empty page.
    const dflt = tool(dataDir, 'find_duplicates', { min_tokens: 10 })
    expect((dflt.data.groups as unknown[]).length).toBe(2)

    // The CLI lists the same groups, whole.
    const all = JSON.parse(cli(['--data-dir', dataDir, 'duplicates', repoId, '--min-tokens', '10', '--json']).stdout) as { groups: Array<{ hash: string; symbols: unknown[] }> }
    expect(all.groups.map((g) => [g.hash, g.symbols.length])).toEqual(groups.map((g, i) => [g.hash, i ? 2 : 700]))

    // A member's own query continues the rest of the group by cursor.
    const key = groups[0]!.symbols[0]!.key
    let seen = 0, cursor: string | null = null
    for (let i = 0; i < 100; i++) {
      const p: any = tool(dataDir, 'find_duplicates', { key, limits: { max_rows: 100 }, min_tokens: 10, ...(cursor ? { cursor } : {}) })
      seen += p.data.groups[0].symbols.length
      cursor = p.completion.next_cursor
      if (!cursor) break
    }
    expect(seen).toBe(699)
  }, 120000)
})
