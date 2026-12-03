import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, withSnapshot } from './helpers.js'

// #949, FR9960 to FR9964: a repository function used through its module without a call is a references row, as a direct name is.
describe('FR9960 FR9961 a Python function used as module.attribute without a call', () => {
  it('is a references row from the top-level and the local import, beside the direct name; a call stays a call', async () => {
    const { dataDir } = await indexedRepo({
      'shop/__init__.py': '',
      'shop/pricing.py': 'def apply_discount(total):\n    return total * 0.9\n\ndef checkout(total):\n    return apply_discount(total)\n',
      'tests/test_hooks.py': 'from shop import pricing\n\ndef test_hook_targets_top_import():\n    assert pricing.apply_discount is not None\n\ndef test_hook_targets_local_import():\n    from shop import pricing as p\n    hooks = (p.apply_discount, p.checkout)\n    assert all(hooks)\n',
      'tests/test_direct.py': 'from shop.pricing import apply_discount\n\ndef test_direct_value():\n    hooks = [apply_discount]\n    assert hooks\n',
    })
    const rows = withSnapshot(dataDir, (db) => db.prepare("select s.name as user, t.name as target, a.type from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type in ('calls','references') and t.name in ('apply_discount','checkout') order by user, target, a.type").all())
    expect(rows).toEqual([
      { user: 'checkout', target: 'apply_discount', type: 'calls' },
      { user: 'test_direct_value', target: 'apply_discount', type: 'references' },
      { user: 'test_hook_targets_local_import', target: 'apply_discount', type: 'references' },
      { user: 'test_hook_targets_local_import', target: 'checkout', type: 'references' },
      { user: 'test_hook_targets_top_import', target: 'apply_discount', type: 'references' },
    ])
  }, 120000)

  it('FR9964 the Python adapter is at least 0.3.7', () => {
    const v = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'syntax', 'src', 'python.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(3007)
  })
})
