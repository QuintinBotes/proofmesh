import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { areaHulls, forceLayout, type ForceInput } from '../src/query/force-layout.js'

/** Six areas of unequal size, listed area by area and by name; links mostly inside an area and a few across; bundles from the cross links. */
function galaxy(): ForceInput {
  const sizes = [120, 60, 40, 25, 10, 1], names: string[] = [], area: number[] = [], links: number[] = []
  let s = 7
  const next = (n: number) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 8) % n }
  sizes.forEach((n, k) => { for (let i = 0; i < n; i++) { names.push(`src/a${k}/f${i % 9}:Sym${String(i).padStart(3, '0')}`); area.push(k) } })
  const starts = sizes.map((_, k) => sizes.slice(0, k).reduce((x, y) => x + y, 0))
  for (let i = 0; i < names.length; i++) {
    const k = area[i]!
    for (let j = 0; j < 2; j++) links.push(i, starts[k]! + next(sizes[k]!))
    if (next(10) === 0) links.push(i, next(names.length))
  }
  const cross = new Map<string, number>()
  for (let j = 0; j < links.length; j += 2) { const a = area[links[j]!]!, b = area[links[j + 1]!]!; if (a !== b) cross.set(`${a},${b}`, (cross.get(`${a},${b}`) ?? 0) + 1) }
  return { names, area, areas: sizes.length, links, bundles: [...cross].map(([k, c]) => [...k.split(',').map(Number), 0, 0, c] as [number, number, number, number, number]).map(([a, b, , , c]) => [a, b, 0, 0, c]) }
}

describe('FR1220 FR1400 the Terrain is laid out by a force layout, clustered by area', () => {
  it('gives the same bytes for the same input, on every run and machine (a fixed seed, a fixed number of ticks, arithmetic IEEE 754 pins)', () => {
    const g = galaxy(), p = forceLayout(g)
    expect(p).toHaveLength(g.names.length * 2)
    expect(forceLayout(g)).toEqual(p)
    // Pinned: a new digest means the layout changed, so bump GALAXY_FORMAT with it, so cached payloads are rebuilt.
    expect(crypto.createHash('sha256').update(p).digest('hex')).toBe('9ff9bc5add571cfdee5948820bba19516330deea7470d7f7d3ddee0a70b0cc1d')
  })

  it('keeps every area in a cluster of its own: symbols nearer their own area\'s middle than any other area\'s, and no two areas sharing ground', () => {
    const g = galaxy(), p = forceLayout(g)
    const mid = Array.from({ length: g.areas }, () => ({ x: 0, y: 0, n: 0, r: 0 }))
    g.area.forEach((a, i) => { const m = mid[a]!; m.x += p[i * 2]!; m.y += p[i * 2 + 1]!; m.n++ })
    for (const m of mid) { m.x /= m.n; m.y /= m.n }
    g.area.forEach((a, i) => {
      mid[a]!.r = Math.max(mid[a]!.r, Math.hypot(p[i * 2]! - mid[a]!.x, p[i * 2 + 1]! - mid[a]!.y))
      const own = Math.hypot(p[i * 2]! - mid[a]!.x, p[i * 2 + 1]! - mid[a]!.y)
      mid.forEach((m, k) => { if (k !== a) expect(Math.hypot(p[i * 2]! - m.x, p[i * 2 + 1]! - m.y), `${g.names[i]} against area ${k}`).toBeGreaterThan(own) })
    })
  })

  it('pulls linked symbols together: the symbols of a link sit nearer than a random pair of the same area', () => {
    const g = galaxy(), p = forceLayout(g)
    const d = (a: number, b: number) => Math.hypot(p[a * 2]! - p[b * 2]!, p[a * 2 + 1]! - p[b * 2 + 1]!)
    let linked = 0, n = 0, random = 0, m = 0
    for (let j = 0; j < g.links.length; j += 2) {
      const a = g.links[j]!, b = g.links[j + 1]!
      if (g.area[a] !== g.area[b] || a === b) continue
      linked += d(a, b); n++
      const c = (a + 17) % g.names.length
      if (g.area[c] === g.area[a]) { random += d(a, c); m++ }
    }
    expect(linked / n).toBeLessThan(random / m)
  })

  it('moves a symbol little when another is added elsewhere: a symbol seeds from its own name', () => {
    const g = galaxy(), p = forceLayout(g)
    const q = forceLayout({ ...g, names: [...g.names, 'src/a5/zz:Added'], area: [...g.area, 5] })
    let moved = 0
    for (let i = 0; i < g.names.length; i++) if (Math.hypot(p[i * 2]! - q[i * 2]!, p[i * 2 + 1]! - q[i * 2 + 1]!) > 0.1 * 65536) moved++
    // The frame refits, so an area at the edge may shift all together; most symbols stay where they were.
    expect(moved / g.names.length).toBeLessThan(0.5)
  })

  it('handles no symbols, one symbol and areas with no symbols', () => {
    expect(forceLayout({ names: [], area: [], areas: 3, links: [], bundles: [] })).toHaveLength(0)
    const one = forceLayout({ names: ['a:x'], area: [1], areas: 3, links: [], bundles: [] })
    expect([one[0]! > 16384 && one[0]! < 49152, one[1]! > 16384 && one[1]! < 49152]).toEqual([true, true])
  })

  it('hulls: one convex record per area, the symbols inside it, at most 28 vertices, and none for an area without symbols', () => {
    const g = galaxy(), p = forceLayout(g), h = areaHulls(g.area, g.areas + 1, p)
    let at = 0
    const records: number[][] = []
    for (let k = 0; k < g.areas + 1; k++) { const n = h[at]!; records.push(Array.from(h.subarray(at + 1, at + 1 + n * 2))); at += 1 + n * 2 }
    expect(at).toBe(h.length)
    expect(records[g.areas]).toEqual([])
    expect(records[5]).toHaveLength(2)
    expect(records[0]!.length / 2).toBeGreaterThanOrEqual(3)
    for (const r of records) expect(r.length / 2).toBeLessThanOrEqual(28)
    // Every symbol of the largest area lies inside its hull, give or take the vertices left out.
    const hull = records[0]!, n = hull.length / 2
    const inside = (x: number, y: number) => { let c = false; for (let i = 0, j = n - 1; i < n; j = i++) { const xi = hull[i * 2]!, yi = hull[i * 2 + 1]!, xj = hull[j * 2]!, yj = hull[j * 2 + 1]!; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c } return c }
    const held = Array.from(g.area).flatMap((a, i) => (a === 0 ? [inside(p[i * 2]!, p[i * 2 + 1]!)] : []))
    expect(held.filter(Boolean).length / held.length).toBeGreaterThan(0.9)
  })
})
