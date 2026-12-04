import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot, rows } from './helpers.js'

// #1011, FR10640 to FR10644: a Django @receiver function handles the signal it names.
const FILES = {
  'requirements.txt': 'django\n',
  'shop/__init__.py': '',
  'shop/signals.py': 'from django.dispatch import Signal\n\norder_paid = Signal()\norder_shipped = Signal()\n',
  'shop/handlers.py': `from django.core.signals import setting_changed
from django.dispatch import receiver
from shop.signals import order_paid, order_shipped

@receiver(order_paid, sender=None)
def on_paid(sender, **kwargs):
    return 1

@receiver([order_paid, order_shipped])
def on_either(sender, **kwargs):
    return 2

@receiver(setting_changed)
def on_setting(*, setting, **kwargs):
    return 3

def plain(sender, **kwargs):
    return 4
`,
}

describe('FR10640 FR10641 FR10642 FR10643 FR10644 Django receiver handles', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)
  const edges = () => withSnapshot(dataDir, (db) => rows(db, 'handles').map((r) => `${r.from} -> ${r.to ?? `(${r.reason})`}`).sort())

  it('FR10640 FR10641 a receiver handles each repository signal it names, with or without sender= and in a list', () => {
    expect(edges()).toEqual(expect.arrayContaining(['shop/handlers:on_paid -> shop/signals:order_paid', 'shop/handlers:on_either -> shop/signals:order_paid', 'shop/handlers:on_either -> shop/signals:order_shipped']))
  }, 240000)
  it('FR10642 a signal the repository does not declare is an unresolved row, and an undecorated function handles nothing', () => {
    expect(edges()).toContain('shop/handlers:on_setting -> (not_indexed)')
    expect(edges().filter((e) => e.startsWith('shop/handlers:plain'))).toEqual([])
    expect(edges()).toHaveLength(4)
  }, 240000)
  it('FR10643 the Python adapter reports version 0.3.10 or later', () => {
    const v = withSnapshot(dataDir, (db) => (db.prepare("select adapter_version v from assertion where type = 'handles' and adapter = 'python' limit 1").get() as { v: string } | undefined)?.v)
    const [a, b, c] = v!.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c! >= 3010).toBe(true)
  }, 240000)
})
