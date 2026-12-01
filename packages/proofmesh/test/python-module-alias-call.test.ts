import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #521: a call on an imported module alias is a module call outside capability, not an untyped receiver.
describe('Python calls on an imported module alias', () => {
  it('models.DateTimeField is outside_capability; a call on a local variable stays untyped_receiver', async () => {
    const { dataDir } = await indexedRepo({
      'app/models.py': 'from django.db import models\n\nclass Checkout(models.Model):\n    created = models.DateTimeField(auto_now_add=True)\n\ndef build(thing):\n    return thing.make()\n',
    })
    const reasons = withSnapshot(dataDir, (db) => db.prepare("select json_extract(detail, '$.callee') as callee, reason from assertion where type = 'calls' and resolution = 'unresolved' order by callee").all() as Array<{ callee: string; reason: string }>)
    expect(reasons).toContainEqual({ callee: 'DateTimeField', reason: 'outside_capability' })
    expect(reasons).toContainEqual({ callee: 'make', reason: 'untyped_receiver' })
  }, 120000)
})
