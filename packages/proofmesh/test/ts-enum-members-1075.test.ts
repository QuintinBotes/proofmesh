import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { cli, indexedRepo, tmpDir, tool } from './helpers.js'

// #1075: a TypeScript enum member is a `field` symbol, as a C# enum member is, and each `Enum.member` read references it (FR10844 to FR10848).
const files = {
  'src/flags.ts': `export enum AcmeFlag { widgetV2Enabled = 'widget-v2-enabled', orderExport = 'order-export' }
export function useFlag(f: AcmeFlag): boolean { return f.length > 3; }
`,
  'src/flagUser.ts': `import { AcmeFlag, useFlag } from './flags';
export const on = () => useFlag(AcmeFlag.widgetV2Enabled);
`,
}

it('FR10844 FR10845 each member is a field symbol named Enum.member; FR10846 each read references it, and only it', async () => {
  const { dataDir } = await indexedRepo(files)
  const found = tool(dataDir, 'find_symbols', { text: 'widgetV2Enabled' })
  expect((found.data.symbols as Array<{ kind: string; path: string; qualified_name: string }>).map((s) => `${s.kind} ${s.path} ${s.qualified_name}`)).toEqual(['field src/flags.ts src/flags:AcmeFlag.widgetV2Enabled'])
  const inbound = (name: string) => JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: { name, path: 'src/flags.ts' }, direction: 'in', types: ['references'], envelope: 'compact' }).data)
  expect(inbound('widgetV2Enabled')).toContain('src/flagUser.ts')
  expect(inbound('orderExport')).not.toContain('src/flagUser.ts')
}, 120000)

it('FR10847 FR10848 a one-edit index replays the unchanged files and seals what a cold index seals', () => {
  const repo = tmpDir('pm-enum-members-')
  for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), t) }
  const idx = (d: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+)/.exec(r.stdout)![1]! }
  const dump = (d: string, id: string) => cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]).stdout
  const fresh = () => { const d = tmpDir(); for (const a of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...a]).status).toBe(0); return d }
  const warm = fresh()
  idx(warm)
  fs.appendFileSync(path.join(repo, 'src/flagUser.ts'), '\nexport const other = () => useFlag(AcmeFlag.orderExport)\n')
  const cold = fresh(), w = idx(warm), c = idx(cold)
  expect(w).toBe(c)
  expect(dump(warm, w)).toBe(dump(cold, c))
  fs.appendFileSync(path.join(repo, 'src/flags.ts'), '\nexport const edited = 1\n')
  const cold2 = fresh(), w2 = idx(warm), c2 = idx(cold2)
  expect(w2).toBe(c2)
  expect(dump(warm, w2)).toBe(dump(cold2, c2))
}, 300000)
