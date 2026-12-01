import { describe, expect, it } from 'vitest'
import { drawnSymbolLinks } from '../src/terrainModel'

describe('FR1410 Terrain symbol link budget on zoom', () => {
  it('keeps every eligible link in payload order when few symbols are drawn', () => {
    const links = Uint32Array.of(0, 1, 0, 2, 1, 0, 3, 0, 1, 3)
    expect(drawnSymbolLinks(links, (i) => i < 2, 1)).toEqual([0, 4])
  })

  it('bounds the submitted geometry when zoom reveals a dense area', () => {
    const nodes = 36_324, perNode = 4
    // Consecutive areas can arrive all at once. The last symbol has both an incoming and an outgoing link.
    const links = new Uint32Array((nodes - 1) * perNode * 2 + 4)
    for (let i = 0; i < nodes - 1; i++) {
      for (let j = 0; j < perNode; j++) {
        const offset = (i * perNode + j) * 2
        links[offset] = i
        links[offset + 1] = (i + j + 1) % (nodes - 1)
      }
    }
    links.set([1, nodes - 1, nodes - 1, 0], links.length - 4)

    expect(drawnSymbolLinks(links, () => false)).toEqual([])
    const sample = drawnSymbolLinks(links, () => true, nodes - 1)
    expect(sample).toHaveLength(2048)
    expect(sample[0]).toBeLessThan(links.length / 4)
    expect(sample.slice(-2)).toEqual([links.length - 4, links.length - 2])
    expect(new Set(sample).size).toBe(sample.length)
    expect(drawnSymbolLinks(links, () => true, nodes - 1)).toEqual(sample)
  })

  it('still caps the drawing when one symbol alone exceeds the budget', () => {
    const links = new Uint32Array(4096 * 2)
    for (let j = 0; j < links.length; j += 2) links[j + 1] = j / 2 + 1
    expect(drawnSymbolLinks(links, () => true, 0)).toHaveLength(2048)
  })
})
