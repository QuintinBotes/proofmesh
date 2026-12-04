import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedDataDir, tmpDir, tool } from './helpers.js'

// #1011, FR10480 to FR10482: Django @receiver handlers and Celery beat tasks named by string are framework entries.
describe('FR10480 FR10481 FR10482 FR10483 Python framework registrations', () => {
  it('reads @receiver handlers and a beat-scheduled task as reachable only by the framework', async () => {
    const repo = tmpDir('pm-1011-')
    const files: Record<string, string> = {
      'shop/__init__.py': '',
      'shop/signals.py': 'from django.core.signals import setting_changed\nfrom django.dispatch import receiver\n\n@receiver(setting_changed)\ndef on_setting(*, setting, **kwargs):\n    return 1\n\ndef plain_unused():\n    return 2\n',
      'shop/tasks.py': 'def nightly():\n    return 1\n\ndef orphan():\n    return 2\n',
      'shop/settings.py': 'CELERY_BEAT_SCHEDULE = {"n": {"task": "shop.tasks.nightly", "schedule": 60}}\n',
      'requirements.txt': 'django\ncelery\n',
    }
    for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), c) }
    const { dataDir } = await indexedDataDir(repo)
    const rows = tool(dataDir, 'find_unused', { kinds: ['function'], path_prefix: 'shop' }).data.symbols as Array<{ name: string; group: string; by?: string }>
    const by = (n: string) => rows.find((r) => r.name === n)
    expect(by('on_setting')?.by).toBe('framework')
    expect(by('nightly')?.by).toBe('framework')
    expect(by('plain_unused')?.group).toBe('unused')
    expect(by('orphan')?.group).toBe('unused')
  }, 120000)
})
