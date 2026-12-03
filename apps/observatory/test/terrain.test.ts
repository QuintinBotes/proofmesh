import zlib from 'node:zlib'
import fc from 'fast-check'
import { beforeAll, describe, expect, it } from 'vitest'
import { parseGalaxy, type GalaxyArea, type GalaxyData } from '../src/galaxyData'
import { adjacency, areaAt, symbolsDrawn, areaCentre, cellRect, coverageOf, DRAWN_BUNDLES, drawnStrokes, FRAME, LABEL_PX, labels, matchLook, terrainOf, type View } from '../src/terrainModel'
import { groupsOf, MAX_GROUPS } from '../src/terrainGroups'
import { galaxyFor } from '../../../packages/proofmesh/src/query/galaxy.js'
import { layoutPositions, packCells, type LayoutCell } from '../../../packages/proofmesh/src/query/layout.js'
import { indexedDataDir } from '../../../packages/proofmesh/test/helpers.js'

let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir()) })
const load = () => { const raw = zlib.gunzipSync(galaxyFor(d).gz); return parseGalaxy(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)) }
/** The frame fitted into a square of side px, as the Terrain fits it. */
const fit = (px: number, at = 0): View => ({ kx: px / FRAME, bx: at, ky: px / FRAME, by: at, width: px + 2 * at, height: px + 2 * at })
const none = { indexed: 0, unsupported: 0, excluded: 0, failed: 0, pending: 0 }

/** A galaxy of many areas, built with the server's own layout and packing: `areas` areas of `files` files of 8 symbols each, linked area to next area. */
function synthetic(areas: number, files: number, inferredEvery = 0): GalaxyData {
  const items: Array<{ path: string; name: string; line: number; byte: number }> = [], area: number[] = []
  for (let a = 0; a < areas; a++) for (let f = 0; f < files; f++) for (let s = 0; s < 8; s++) { items.push({ path: `src/a${a}/sub${f % 3}/f${f}.ts`, name: `src/a${a}/sub${f % 3}/f${f}:sym${s}`, line: s + 1, byte: s }); area.push(a) }
  const cells: LayoutCell[] = []
  const positions = layoutPositions(items, cells)
  const packed = packCells(cells)
  const bundles: Array<[number, number, number, number, number]> = []
  for (let a = 0; a < areas; a++) { bundles.push([a, (a + 1) % areas, 0, 0, 100 - a]); if (inferredEvery && a % inferredEvery === 0) bundles.push([a, (a + 2) % areas, 1, 1, 3]) }
  const ar: GalaxyArea[] = Array.from({ length: areas }, (_, a) => ({ name: `src/a${a}`, count: files * 8, files: { ...none, indexed: files }, calls: { sites: 100, unresolved: a % 2 ? 10 : 1 }, gaps: [] }))
  return {
    snapshotId: 's', n: items.length, links: new Uint32Array(), degree: new Uint32Array(items.length), area: Uint16Array.from(area), kind: new Uint8Array(items.length), positions,
    kinds: ['method'], areas: ar, names: items.map((x) => x.name), files: [],
    cells: { rects: packed.rects, parent: packed.parent, count: packed.count, names: new TextDecoder().decode(packed.cellNames).split('\n') }, bundles, relTypes: ['calls', 'injects'], hulls: [],
  }
}

describe('FR056 FR1400 FR1401 the Terrain draws each area as a cell of the snapshot\'s layout', () => {
  it('every area with symbols is the cell of its two directories, holding its symbols, and every symbol sits in its area\'s cell', () => {
    const g = load(), t = terrainOf(g)
    expect(g.areas.map((a, k) => [a.name, t.areaCell[k]! >= 0 ? t.paths[t.areaCell[k]!] : null])).toEqual([['packages/api', 'packages/api'], ['packages/billing', 'packages/billing'], ['packages/format', 'packages/format'], ['packages/legacy', 'packages/legacy'], ['(root)', null]])
    g.areas.forEach((a, k) => { if (a.count) expect(g.cells.count[t.areaCell[k]!]).toBe(a.count) })
    const r = g.cells.rects
    for (let i = 0; i < g.n; i++) {
      const c = t.areaCell[g.area[i]!]!, x = g.positions[i * 2]!, y = g.positions[i * 2 + 1]!
      expect(x >= r[c * 4]! && x <= r[c * 4]! + r[c * 4 + 2]! && y >= r[c * 4 + 1]! && y <= r[c * 4 + 1]! + r[c * 4 + 3]!, g.names[i]).toBe(true)
    }
    // Files are leaves inside their area.
    const handler = t.paths.indexOf('packages/api/src/handler.ts')
    expect([t.isFile[handler], g.areas[t.cellArea[handler]!]!.name, t.cellDepth[handler]]).toEqual([1, 'packages/api', 2])
  })

  it('an area of fewer than two directories is its directory\'s own files, beside its subdirectories', () => {
    const items = [{ path: 'src/index.ts', name: 'src/index:main', line: 1, byte: 0 }, { path: 'src/driver/pg.ts', name: 'src/driver/pg:Pg', line: 1, byte: 0 }, { path: 'cli.ts', name: 'cli:run', line: 1, byte: 0 }]
    const cells: LayoutCell[] = []
    const positions = layoutPositions(items, cells), packed = packCells(cells)
    const areas: GalaxyArea[] = ['src', 'src/driver', '(root)'].map((name) => ({ name, count: 1, files: { ...none, indexed: 1 }, calls: { sites: 0, unresolved: 0 }, gaps: [] }))
    const g = { n: 3, areas, positions, area: Uint16Array.from([0, 1, 2]), bundles: [], relTypes: [], cells: { rects: packed.rects, parent: packed.parent, count: packed.count, names: new TextDecoder().decode(packed.cellNames).split('\n') } } as unknown as GalaxyData
    const t = terrainOf(g)
    // Each area's cell holds that area's symbol and no other.
    for (let i = 0; i < 3; i++) {
      const c = t.areaCell[i]!, r = g.cells.rects
      expect(g.cells.count[c]).toBe(1)
      expect(positions[i * 2]! >= r[c * 4]! && positions[i * 2]! <= r[c * 4]! + r[c * 4 + 2]!, areas[i]!.name).toBe(true)
    }
    expect(t.paths[t.areaCell[0]!]).toBe('src')
  })
})

describe('FR1402 bundles: at rest the twelve strongest, plus every inferred one; on hover, all of an area\'s', () => {
  it('pairs the payload\'s bundles by direction, with each basis\'s count and type', () => {
    const g = load(), t = terrainOf(g)
    const name = (k: number) => g.areas[k]!.name
    expect(t.pairs.map((p) => [name(p.from), name(p.to), p.observed, p.inferred])).toEqual([['packages/api', 'packages/billing', 1, 0], ['packages/billing', 'packages/format', 1, 0]])
    expect(t.pairs[0]!.types).toEqual([{ type: 'calls', observed: 1, inferred: 0 }])
  })

  it('draws at most twelve observed bundles at rest, every inferred one, and on hover every bundle into or out of the area', () => {
    const g = synthetic(40, 2, 5), t = terrainOf(g)
    const rest = drawnStrokes(t.pairs, null)
    expect(rest.filter((s) => s.basis === 'observed')).toHaveLength(DRAWN_BUNDLES)
    expect(rest.filter((s) => s.basis === 'inferred')).toHaveLength(8)
    // The strongest observed bundles are the ones drawn.
    expect(Math.min(...rest.filter((s) => s.basis === 'observed').map((s) => s.count))).toBe(100 - (DRAWN_BUNDLES - 1))
    const hover = drawnStrokes(t.pairs, 31)
    const touching = t.pairs.filter((p) => p.from === 31 || p.to === 31)
    for (const p of touching) for (const basis of ['observed', 'inferred'] as const) if (p[basis]) expect(hover.some((s) => s.pair === p && s.basis === basis), `${p.from}->${p.to} ${basis}`).toBe(true)
    expect(touching.length).toBeGreaterThan(0)
    expect(rest.some((s) => s.pair.from === 31 || s.pair.to === 31)).toBe(false)
  })
})

describe('FR1404 semantic zoom: labels by on-screen size, never overlapping', () => {
  const everyone = (g: GalaxyData) => Uint32Array.from({ length: g.n }, (_, i) => i)
  it('at fit, every area large enough is named with its count; symbols are named once they are far enough apart, and not before', () => {
    const g = load(), t = terrainOf(g)
    expect(labels(g, t, fit(800)).filter((l) => l.kind === 'area').map((l) => l.text).sort()).toEqual(['api 5', 'billing 3', 'format 1', 'legacy 1'])
    // An area too small to label has no label at all: its name is in the tooltip and the table.
    expect(labels(g, t, fit(60)).filter((l) => l.kind === 'area')).toEqual([])
    // Thirty areas of 72 symbols: areas at fit, then symbols as they spread out on screen.
    const s = synthetic(30, 9), ts = terrainOf(s)
    const kinds = (px: number) => new Set(labels(s, ts, { ...fit(px), width: 1400, height: 900 }, { hubs: everyone(s) }).map((l) => l.kind))
    expect(kinds(300)).toEqual(new Set(['area']))
    expect(kinds(2000).has('symbol')).toBe(true)
    expect(new Set(labels(s, ts, { kx: 40000 / FRAME, bx: -20000, ky: 40000 / FRAME, by: -20000, width: 1400, height: 900 }, { hubs: everyone(s) }).map((l) => l.kind)).has('symbol')).toBe(true)
  })

  it('the busiest symbols are named first, and more as the zoom grows; a pinned symbol is named at any zoom', () => {
    const s = synthetic(4, 9), ts = terrainOf(s)
    s.degree.forEach((_, i) => { s.degree[i] = i % 7 === 0 ? 50 : 1 })
    const hubs = Uint32Array.from(everyone(s)).sort((a, b) => s.degree[b]! - s.degree[a]! || a - b)
    // The same point of the map stays in the middle while the zoom grows; the share of the symbols on screen that are named grows with it.
    const at = (px: number): View => ({ kx: px / FRAME, bx: 700 - (px * 0.5), ky: px / FRAME, by: 450 - px * 0.5, width: 1400, height: 900 })
    const share = (px: number) => {
      const v = at(px), named = labels(s, ts, v, { hubs }).filter((l) => l.kind === 'symbol')
      const seen = Array.from({ length: s.n }, (_, i) => i).filter((i) => { const x = s.positions[i * 2]! * v.kx + v.bx, y = s.positions[i * 2 + 1]! * v.ky + v.by; return x >= 0 && y >= 0 && x <= v.width && y <= v.height }).length
      const order = named.map((l) => s.degree[l.index]!)
      expect(order).toEqual([...order].sort((x, y) => y - x))
      return { named: named.length, seen, fraction: named.length / Math.max(1, seen) }
    }
    const [low, high] = [share(420), share(800)]
    expect(low.named).toBeGreaterThan(0)
    expect(high.fraction).toBeGreaterThan(low.fraction)
    // Too far out to name symbols by their spacing, the pinned ones are still named.
    const named = labels(s, ts, { ...fit(150), width: 1400, height: 900, bx: 600, by: 300 }, { pinned: Array.from({ length: 40 }, (_, j) => j * 7) }).filter((l) => l.kind === 'symbol')
    expect(named.length).toBeGreaterThan(0)
  })

  it('FR9840 a pinned neighbourhood is named before the busiest symbols, so a symbol named without it goes only where a label placed with it takes its room (#914)', () => {
    const s = synthetic(4, 9), ts = terrainOf(s)
    s.degree.forEach((_, i) => { s.degree[i] = 1 + ((i * 2654435761) >>> 0) % 60 })
    const hubs = Uint32Array.from(Array.from({ length: s.n }, (_, i) => i)).sort((a, b) => s.degree[b]! - s.degree[a]! || a - b)
    const hit = (a: { left: number; width: number; top: number; height: number }, b: typeof a) => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height
    let dropped = 0
    fc.assert(fc.property(fc.double({ min: 400, max: 4000, noNaN: true }), fc.double({ min: -1, max: 0, noNaN: true }), fc.double({ min: -1, max: 0, noNaN: true }), fc.array(fc.integer({ min: 0, max: 80 }), { minLength: 1, maxLength: 15 }), (px, ox, oy, near) => {
      const v = { kx: px / FRAME, bx: ox * px, ky: px / FRAME, by: oy * px, width: 1400, height: 900 }
      const plain = labels(s, ts, v, { hubs }), lit = labels(s, ts, v, { hubs, pinned: near.map((j) => hubs[j]!) })
      for (const b of plain.filter((l) => l.kind === 'symbol')) if (!lit.some((l) => l.key === b.key)) { dropped++; expect(lit.some((l) => hit(b, l)), `${b.text} left out with nothing over its place`).toBe(true) }
    }), { numRuns: 500 })
    // FR9842: the neighbourhood rule has its entry in policy/traceability.json and its line in CHANGELOG.md.
    // The check is not vacuous: lighting a neighbourhood does cost some symbols their names.
    expect(dropped).toBeGreaterThan(0)
  })

  it('no two labels overlap and every labelled area is at least LABEL_PX on both sides, at any zoom and pan', () => {
    const g = synthetic(30, 9), t = terrainOf(g), hubs = everyone(g)
    fc.assert(fc.property(fc.double({ min: 200, max: 400000, noNaN: true }), fc.double({ min: -1, max: 0, noNaN: true }), fc.double({ min: -1, max: 0, noNaN: true }), (px, ox, oy) => {
      const v = { kx: px / FRAME, bx: ox * px, ky: px / FRAME, by: oy * px, width: 1400, height: 900 }
      const ls = labels(g, t, v, { hubs, pinned: [0, 5, 77, 400] })
      // A symbol pinned and busy is named once.
      expect(new Set(ls.map((l) => l.key)).size).toBe(ls.length)
      for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
        const a = ls[i]!, b = ls[j]!
        expect(a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + 16 && b.top < a.top + 16, `${a.text} / ${b.text}`).toBe(false)
      }
      for (const l of ls) if (l.kind === 'area') { const r = cellRect(g, v, t.areaCell[l.index]!); expect(Math.min(r.width, r.height)).toBeGreaterThanOrEqual(LABEL_PX) }
    }), { numRuns: 200 })
  })

  it('an area is the one whose hull holds the pointer, and none when the pointer is over empty ground', () => {
    const g = load(), t = terrainOf(g), v = fit(800)
    const k = g.area[0]!, [cx, cy] = areaCentre(g, t, k)
    expect(areaAt(g, t, v, cx * v.kx + v.bx, cy * v.ky + v.by)).toBe(k)
    expect(areaAt(g, t, v, 1, 1)).toBe(-1)
  })

  it('a symbol\'s neighbours are the symbols it is linked to, either way round', () => {
    const g = load(), a = adjacency(g)
    expect(a.starts).toHaveLength(g.n + 1)
    expect(a.list).toHaveLength(g.links.length)
    for (let j = 0; j < g.links.length; j += 2) {
      const x = g.links[j]!, y = g.links[j + 1]!
      expect(a.list.subarray(a.starts[x], a.starts[x + 1])).toContain(y)
      expect(a.list.subarray(a.starts[y], a.starts[y + 1])).toContain(x)
    }
  })
})

describe('FR1405 coverage: hatching for unresolved calls, a ghost for files not analysed', () => {
  const area = (files: Partial<typeof none>, sites: number, unresolved: number, gaps: Array<[string, number]> = []): GalaxyArea => ({ name: 'src/x', count: 5, files: { ...none, ...files }, calls: { sites, unresolved }, gaps })
  it('hatches an area with more than 4% of at least 20 calls unresolved, and says how many and why', () => {
    expect(coverageOf(area({ indexed: 3 }, 100, 4))).toEqual({ hatched: false, ghost: false, text: '' })
    expect(coverageOf(area({ indexed: 3 }, 100, 5))).toEqual({ hatched: true, ghost: false, text: 'src/x: 5% of 100 calls unresolved' })
    expect(coverageOf(area({ indexed: 3 }, 19, 19)).hatched).toBe(false)
    expect(coverageOf(area({ indexed: 3, unsupported: 2 }, 0, 0, [['no_adapter:.rb', 2]]))).toEqual({ hatched: false, ghost: true, text: 'src/x: 2 files not analysed (no_adapter:.rb 2)' })
  })
})

/** One large area of a realistic shape (#527): nested folders, files of very different sizes, links mostly within a folder, a few across. */
function uneven(): GalaxyData {
  const dirs: Array<[string, number, number]> = [['core/auth', 6, 40], ['core/db', 9, 60], ['core/db/migrations', 14, 8], ['api/routes', 12, 14], ['api/controllers', 20, 45], ['services/billing', 8, 70], ['services/billing/tax', 4, 50], ['services/orders', 11, 85], ['ui/components/forms', 15, 30], ['ui/components/charts', 6, 95], ['ui/hooks', 10, 10], ['util', 14, 8], ['models', 20, 20]]
  let seed = 7
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  const items: Array<{ path: string; name: string; line: number; byte: number }> = []
  const byFile: number[][] = [], paths: string[] = []
  for (const [dir, files, mean] of dirs) for (let f = 0; f < files; f++) {
    const n = Math.max(1, Math.round(mean * Math.exp((rnd() - 0.5) * 1.6))), at: number[] = []
    for (let s2 = 0; s2 < n; s2++) { at.push(items.length); items.push({ path: `big/src/${dir}/f${f}.ts`, name: `big/src/${dir}/f${f}:sym${s2}`, line: s2 + 1, byte: s2 }) }
    byFile.push(at); paths.push(`big/src/${dir}/f${f}.ts`)
  }
  const links: number[] = []
  for (const at of byFile) for (const a of at) if (rnd() < 0.6) { const other = byFile[Math.floor(rnd() * byFile.length)]!; links.push(a, other[Math.floor(rnd() * other.length)]!) }
  const cells: LayoutCell[] = []
  const positions = layoutPositions(items, cells)
  const packed = packCells(cells)
  let x0 = 65535, y0 = 65535, x1 = 0, y1 = 0
  for (let i = 0; i < items.length; i++) { x0 = Math.min(x0, positions[i * 2]!); x1 = Math.max(x1, positions[i * 2]!); y0 = Math.min(y0, positions[i * 2 + 1]!); y1 = Math.max(y1, positions[i * 2 + 1]!) }
  return {
    snapshotId: 's', n: items.length, links: Uint32Array.from(links), degree: new Uint32Array(items.length), area: new Uint16Array(items.length), kind: new Uint8Array(items.length),
    positions, kinds: ['method'], areas: [{ name: 'big/src', count: items.length, files: { ...none, indexed: byFile.length }, calls: { sites: 100, unresolved: 1 }, gaps: [] }], names: items.map((x) => x.name), files: paths, fileAt: Uint32Array.from(items, (_, i) => byFile.findIndex((at) => at.includes(i))),
    cells: { rects: packed.rects, parent: packed.parent, count: packed.count, names: new TextDecoder().decode(packed.cellNames).split('\n') }, bundles: [], relTypes: ['calls'],
    hulls: [Uint16Array.of(x0, y0, x1, y0, x1, y1, x0, y1)],
  }
}

describe('#527 a large area is drawn as named groups, packed without overlap, until its symbols are far enough apart', () => {
  const big = uneven(), t = terrainOf(big), small = synthetic(2, 10)
  const overlap = (a: { rect: { left: number; top: number; width: number; height: number } }, b: typeof a) => a.rect.left < b.rect.left + b.rect.width - 0.01 && b.rect.left < a.rect.left + a.rect.width - 0.01 && a.rect.top < b.rect.top + b.rect.height - 0.01 && b.rect.top < a.rect.top + a.rect.height - 0.01
  it('the groups hold every symbol once, never overlap, and number between 8 and 40 across the zooms that draw groups', () => {
    for (const px of [500, 700, 1000, 1600]) {
      const v = fit(px, 20), set = groupsOf(big, t, v)
      expect(symbolsDrawn(big, t, v, 0)).toBe(false)
      expect(set.groups.reduce((n, g) => n + g.count, 0)).toBe(big.n)
      expect(set.groups.length).toBeGreaterThanOrEqual(8)
      expect(set.groups.length).toBeLessThanOrEqual(MAX_GROUPS)
      for (let i = 0; i < set.groups.length; i++) for (let j = i + 1; j < set.groups.length; j++) expect(overlap(set.groups[i]!, set.groups[j]!)).toBe(false)
    }
  })
  it('groups are named by their folder or file, a folder opens into its children as the zoom grows, and the same view gives the same groups', () => {
    const near = groupsOf(big, t, fit(500, 20)), nearer = groupsOf(big, t, fit(1600, 20))
    expect(near.groups.every((g) => g.name.length > 0 && !/^\d+$/.test(g.name))).toBe(true)
    expect(nearer.groups.length).toBeGreaterThan(near.groups.length - 1)
    expect(nearer.groups.some((g) => /^f\d+\.ts$/.test(g.name))).toBe(true)
    expect(nearer.frames.length).toBeGreaterThan(0)
    expect(groupsOf(big, t, fit(1000, 20))).toEqual(groupsOf(big, t, fit(1000, 20)))
  })
  it('bundles join groups that hold linked symbols, and no group is joined to itself', () => {
    const set = groupsOf(big, t, fit(1000, 20))
    expect(set.bundles.length).toBeGreaterThan(0)
    expect(set.bundles.every((b) => b.from !== b.to && b.count > 0 && set.groups[b.from] && set.groups[b.to])).toBe(true)
    // Exact: each bundle's count is the links between the files of its two groups, by each symbol's file.
    const groupOfSymbol = (i: number) => set.groups.findIndex((g) => big.cells.names[g.cell] === undefined ? false : terrainOf(big).paths[g.cell] === big.files[big.fileAt![i]!] || big.files[big.fileAt![i]!]!.startsWith(`${terrainOf(big).paths[g.cell]}/`))
    const b = set.bundles[0]!
    let n = 0
    for (let j = 0; j < big.links.length; j += 2) { const x = groupOfSymbol(big.links[j]!), y = groupOfSymbol(big.links[j + 1]!); if ((x === b.from && y === b.to) || (x === b.to && y === b.from)) n++ }
    expect(b.count).toBe(n)
  })
  it('the labels name the groups by folder or file, never overlap, and the area is named at its edge', () => {
    const v = fit(1000, 20), set = groupsOf(big, t, v), ls = labels(big, t, v, { groups: set })
    const named = ls.filter((l) => l.kind === 'group')
    expect(named.length).toBeGreaterThan(5)
    expect(named.every((l) => set.groups.some((g) => g.cell === l.index && g.name.startsWith(l.text.replace('…', ''))))).toBe(true)
    for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
      const a = ls[i]!, b = ls[j]!, ax = a.left, bx = b.left
      expect(ax < bx + b.width && bx < ax + a.width && a.top < b.top + b.height && b.top < a.top + a.height).toBe(false)
    }
  })
  it('close enough, the symbols are drawn and no group stands for them; a small area never has groups', () => {
    expect(symbolsDrawn(big, t, fit(40000), 0)).toBe(true)
    expect(groupsOf(big, t, fit(40000)).groups).toEqual([])
    expect([0, 1].map((k) => symbolsDrawn(small, terrainOf(small), fit(120), k))).toEqual([true, true])
    expect(groupsOf(small, terrainOf(small), fit(120)).groups).toEqual([])
  })
})

describe('#525 a broad search draws its matches smaller and fainter, so they do not merge into masses', () => {
  it('keeps full marks up to a hundred matches, then shrinks size and opacity as matches grow, never to nothing', () => {
    expect(matchLook(1)).toEqual({ scale: 1.5, minPx: 9, maxPx: 30, alpha: 1 })
    expect(matchLook(100)).toEqual({ scale: 1.5, minPx: 9, maxPx: 30, alpha: 1 })
    const [a, b, c] = [matchLook(1600), matchLook(10821), matchLook(1e6)]
    expect(a.minPx).toBeLessThan(9); expect(b.minPx).toBeLessThan(a.minPx); expect(c.minPx).toBeGreaterThanOrEqual(2.5)
    expect(b.alpha).toBeLessThan(a.alpha); expect(c.alpha).toBeGreaterThanOrEqual(0.45)
    expect(b.maxPx).toBeLessThan(10)
  })
})
