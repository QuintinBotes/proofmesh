import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, rows, symbolId, tool, withSnapshot } from './helpers.js'

// #1008, FR10410 to FR10413 (FR10413: the entries and the changelog line).
describe('FR10410 FR10411 FR10412 a class that defines every method of a typing.Protocol implements it', () => {
  it('is an inferred implements edge and an overrides edge per method, only where every method is defined and the argument count accepts the Protocol\'s calls', async () => {
    const { dataDir } = await indexedRepo({
      'shop/protocols.py': 'from typing import Protocol\n\nclass PriceLookup(Protocol):\n    def price_of(self, sku: str) -> int: ...\n\nclass Closer(Protocol):\n    def close(self) -> None: ...\n    def flush(self, now: bool = False) -> None: ...\n\nclass Named(Protocol):\n    name: str\n    def label(self) -> str: ...\n',
      'shop/impl.py': 'class TablePriceLookup:\n    def price_of(self, sku: str) -> int:\n        return 1\n\nclass Wrong:\n    def price_of(self) -> int:\n        return 1\n\nclass Base:\n    def close(self) -> None: ...\n\nclass File(Base):\n    def flush(self, now=False, extra=None) -> None: ...\n    def label(self):\n        return "x"\n\nclass Half:\n    def close(self) -> None: ...\n',
      'shop/use.py': 'from .protocols import PriceLookup\n\ndef total(lookup: PriceLookup, skus: list[str]) -> int:\n    return sum(lookup.price_of(s) for s in skus)\n',
    })
    withSnapshot(dataDir, (db) => {
      const edges = (type: string) => rows(db, type).filter((r) => r.resolution === 'resolved' && r.detail?.inferred).map((r) => `${r.from} -> ${r.to}`).sort()
      expect(edges('implements')).toEqual(['shop/impl:File -> shop/protocols:Closer', 'shop/impl:TablePriceLookup -> shop/protocols:PriceLookup'])
      expect(edges('overrides')).toEqual(['shop/impl:Base.close -> shop/protocols:Closer.close', 'shop/impl:File.flush -> shop/protocols:Closer.flush', 'shop/impl:TablePriceLookup.price_of -> shop/protocols:PriceLookup.price_of'])
    })
    const dependents = (tool(dataDir, 'analyze_impact', { subject_ids: [symbolId(dataDir, 'shop/impl:TablePriceLookup.price_of')] }).data as unknown as { dependents: Array<{ qualified_name: string }> }).dependents
    expect(dependents.map((d) => d.qualified_name)).toContain('shop/use:total')
  }, 180000)

  it('FR10412 the Python adapter is at least 0.3.8', () => {
    const v = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'syntax', 'src', 'python.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(3008)
  })
})
