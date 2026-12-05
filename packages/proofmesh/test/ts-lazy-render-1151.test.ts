import { describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool } from './helpers.js'

const files = {
  'package.json': '{"name":"acme-widgets","version":"1.0.0","dependencies":{"react":"^18.0.0"}}',
  'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","module":"esnext","target":"es2020","moduleResolution":"bundler","strict":true}}',
  'src/Widget.tsx': 'export const Widget = () => <b>widget</b>\nexport default Widget\n',
  'src/Panel.tsx': [
    "import { lazy } from 'react'", '',
    "const LazyWidget = lazy(async () => import('./Widget'))",
    'const Inner = () => <i>inner</i>', '',
    'export const Panel = () => (', '  <div>', '    <LazyWidget />', '    <Inner />', '  </div>', ')', '',
  ].join('\n'),
  'src/main.ts': "import { Panel } from './Panel'\nconsole.log(Panel)\n",
}

describe('FR11340, FR11341: a rendered lazy constant is used (#1151)', () => {
  it('FR11340 find_unused does not list LazyWidget and Panel renders it', async () => {
    const { dataDir } = await indexedRepo(files)
    const rows = tool(dataDir, 'find_unused', {}).data.symbols as Array<{ name: string; group: string }>
    expect(rows.filter((r) => r.group === 'unused').map((r) => r.name)).not.toContain('LazyWidget')
    const rel = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'src/Panel:LazyWidget'), direction: 'in', types: ['renders'] }).data)
    expect(rel).toContain('Panel')
    const out = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'src/Panel:Panel'), direction: 'out', types: ['renders'] }).data)
    expect(out).toContain('Widget')
  }, 180000)
})
