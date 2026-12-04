import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

type Row = { name: string; path: string; group: string; by?: string }

describe('FR10850 to FR10853 Storybook story files are loaded by convention (#1077)', () => {
  it('FR10850 FR10851 FR10852 FR10853 story exports are reachable_only_by framework, not unused; the story files are storybook entries, not not_imported', async () => {
    const { dataDir } = await indexedRepo({
      'src/ui/Widget.tsx': 'export const Widget = () => <div>w</div>;\nexport const Dead = () => <div>d</div>;\n',
      'src/ui/Widget.story.tsx': "import { Widget } from './Widget';\nexport default { title: 'Widget', component: Widget };\nexport const Empty = () => <Widget />;\nexport const Loading = () => <Widget />;\n",
      'src/ui/Order.stories.tsx': "import { Widget } from './Widget';\nexport default { title: 'Order', component: Widget };\nexport const Primary = { args: {} };\n",
    })
    const rows = tool(dataDir, 'find_unused', { path_prefix: 'src/ui' }).data.symbols as Row[]
    const by = (n: string) => rows.find((r) => r.name === n)
    expect(['Empty', 'Loading', 'Primary'].map((n) => [by(n)?.group, by(n)?.by])).toEqual(Array(3).fill(['reachable_only_by', 'framework']))
    expect(by('Dead')?.group).toBe('unused')
    const entries = tool(dataDir, 'find_entry_points', {})
    const list = entries.data.entries as Array<{ reason: string; path: string }>
    expect(list.filter((e) => e.reason === 'storybook').map((e) => e.path)).toEqual(['src/ui/Order.stories.tsx', 'src/ui/Widget.story.tsx'])
    expect(list.filter((e) => e.reason === 'not_imported').map((e) => e.path)).not.toContain('src/ui/Widget.story.tsx')
    expect(entries.limitations.join('\n')).toContain('Storybook loads it by convention')
  }, 180000)
})
