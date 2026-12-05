import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { cli, indexedRepo, tmpDir, tool } from './helpers.js'

// #1074: each name of an exported array or object destructuring declaration is a variable symbol (FR10840 to FR10843).
const files = {
  'src/selectors.ts': `const pick = (names: string[]) => names.map((n) => (s: Record<string, string>) => s[n]);
export const [getOrderName, getOrderId] = pick(['name', 'id']);
const lookup = { widgetName: () => 'w', widgetId: () => 1, deep: { inner: () => 2 }, more: 3 };
export const { widgetName, widgetId, deep: { inner: renamed }, ...rest } = lookup;
`,
  'src/useSelectors.ts': `import { getOrderName, widgetName, renamed } from './selectors';
export function show() { return [getOrderName({ name: 'a' }), widgetName(), renamed()]; }
`,
}
const names = (r: { data: Record<string, unknown> }) => (r.data.symbols as Array<{ kind: string; path: string }>).map((s) => `${s.kind} ${s.path}`)

it('FR10840 FR10841 each binding, nested, renamed and rest, is a variable symbol; FR10842 its callers resolve to it', async () => {
  const { dataDir } = await indexedRepo(files)
  for (const n of ['getOrderName', 'getOrderId', 'widgetName', 'widgetId', 'renamed', 'rest']) expect(names(tool(dataDir, 'find_symbols', { text: n })), n).toEqual(['variable src/selectors.ts'])
  expect(names(tool(dataDir, 'find_symbols', { text: 'deep' })).filter((s) => s.startsWith('variable'))).toEqual([])
  for (const n of ['getOrderName', 'widgetName', 'renamed']) {
    const r = tool(dataDir, 'get_relationships', { subject_id: { name: n, path: 'src/selectors.ts' }, direction: 'in', types: ['calls'], envelope: 'compact' })
    expect(JSON.stringify(r.data), n).toContain('show')
  }
}, 120000)

it('FR10843 a one-edit index replays the unchanged file and seals what a cold index seals', () => {
  const repo = tmpDir('pm-destructured-')
  for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), t) }
  const idx = (d: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+)/.exec(r.stdout)![1]! }
  const dump = (d: string, id: string) => cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]).stdout
  const fresh = () => { const d = tmpDir(); for (const a of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...a]).status).toBe(0); return d }
  const warm = fresh()
  idx(warm)
  fs.appendFileSync(path.join(repo, 'src/useSelectors.ts'), '\nexport const again = () => widgetName()\n')
  const cold = fresh(), w = idx(warm), c = idx(cold)
  expect(w).toBe(c)
  expect(dump(warm, w)).toBe(dump(cold, c))
}, 300000)
