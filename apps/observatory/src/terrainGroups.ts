// The groups a large area is drawn as until its symbols are far enough apart to draw (#527): its folders, then its files, packed as a
// treemap inside the area's hull, sized by symbol count, and cut at the level that gives a readable number on screen. Pure, no DOM.
// The layout is by path and symbol count only, so it is deterministic and the same for every view; the zoom only picks how deep to open it.
import type { GalaxyData } from './galaxyData'
import { areaCentre, hullOf, symbolsDrawn, toScreen, type Rect, type Terrain, type View } from './terrainModel'

/** At most this many groups are on screen at once, over every large area. */
export const MAX_GROUPS = 40
/** A group is opened into its children only while its shorter side is this many pixels. */
export const OPEN_PX = 90
/** A group is readable, and worth opening a folder into, from this many pixels across. */
export const READ_PX = 24
/** At most this many bundles are drawn between groups. */
export const GROUP_BUNDLES = 10

export type Group = { cell: number; area: number; rect: Rect; count: number; name: string; /** A frame's header, in pixels. */ head: number }
export type GroupBundle = { from: number; to: number; count: number }
export type GroupSet = { groups: Group[]; /** The folders opened into their children: outlines with a name over them. */ frames: Group[]; bundles: GroupBundle[]; /** The areas drawn as groups rather than symbols. */ areas: Set<number> }

type Tree = {
  area: number
  /** Per node, parents first: its cell, children (largest first), symbols, name and box in layout units, and its header's height. */
  cell: number[]; kids: number[][]; count: number[]; name: string[]; x: number[]; y: number[]; w: number[]; h: number[]; head: number[]
  /** A node's leaves are lo to hi in the order of the leaves. */
  lo: number[]; hi: number[]
  /** The links between symbols of two files, as leaf numbers and their number. */
  pairs: Array<[number, number, number]>
}
const trees = new WeakMap<GalaxyData, Map<number, Tree>>()

const inside = (h: Uint16Array, x: number, y: number) => {
  let in_ = false
  for (let i = 0, j = h.length - 2; i < h.length; j = i, i += 2) if ((h[i + 1]! > y) !== (h[j + 1]! > y) && x < ((h[j]! - h[i]!) * (y - h[i + 1]!)) / (h[j + 1]! - h[i + 1]!) + h[i]!) in_ = !in_
  return in_
}
/** A large box of the hull's shape that sits inside it: the biggest of a few boxes of about its shape, round its centre and a little off it; the area's own cell when it has no hull. */
function inscribed(d: GalaxyData, t: Terrain, k: number): [number, number, number, number] {
  const raw = hullOf(d, k), c = t.areaCell[k]!, r = d.cells.rects
  if (raw.length < 6) return [r[c * 4]!, r[c * 4 + 1]!, r[c * 4 + 2]!, r[c * 4 + 3]!]
  // The drawn outline stands off the hull by a margin: the boxes may use some of it.
  const [gx, gy] = areaCentre(d, t, k), h = raw.map((q, i) => (i % 2 ? gy + (q - gy) * 1.03 : gx + (q - gx) * 1.03)) as unknown as Uint16Array
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (let i = 0; i < h.length; i += 2) { x0 = Math.min(x0, h[i]!); x1 = Math.max(x1, h[i]!); y0 = Math.min(y0, h[i + 1]!); y1 = Math.max(y1, h[i + 1]!) }
  const [mx, my] = areaCentre(d, t, k), bw = x1 - x0, bh = y1 - y0
  let best: [number, number, number, number] = [mx, my, 0, 0]
  for (const ox of [-0.2, -0.1, 0, 0.1, 0.2]) for (const oy of [-0.2, -0.1, 0, 0.1, 0.2]) for (const shape of [0.7, 0.85, 1, 1.2, 1.45]) {
    const cx = mx + ox * bw, cy = my + oy * bh, hw = (bw / 2) * Math.sqrt(shape), hh = (bh / 2) / Math.sqrt(shape)
    const ok = (s: number) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].every(([a, b]) => inside(h, cx + a! * hw * s, cy + b! * hh * s))
    if (!inside(h, cx, cy)) continue
    let lo = 0, hi = 1
    for (let i = 0; i < 14; i++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m }
    if (lo * lo * hw * hh > best[2] * best[3] / 4) best = [cx, cy, 2 * hw * lo, 2 * hh * lo]
  }
  return [best[0] - best[2] / 2, best[1] - best[3] / 2, best[2], best[3]]
}

/** Squarified treemap: the values, largest first, as boxes filling x, y, w, h. */
function squarify(v: number[], x: number, y: number, w: number, h: number, put: (i: number, x: number, y: number, w: number, h: number) => void) {
  const total = v.reduce((a, b) => a + b, 0)
  if (!total || w <= 0 || h <= 0) return v.forEach((_, i) => put(i, x, y, 0, 0))
  const a = v.map((q) => (q * w * h) / total)
  for (let i = 0; i < a.length;) {
    const side = Math.min(w, h)
    let j = i, row = 0, best = Infinity
    while (j < a.length) {
      const s = row + a[j]!, worst = Math.max((side * side * a[i]!) / (s * s), (s * s) / (side * side * a[j]!))
      if (j > i && worst > best) break
      best = worst; row = s; j++
    }
    const thick = row / side
    if (w >= h) { let cy = y; for (let k = i; k < j; k++) { const q = a[k]! / thick; put(k, x, cy, thick, q); cy += q } x += thick; w -= thick }
    else { let cx = x; for (let k = i; k < j; k++) { const q = a[k]! / thick; put(k, cx, y, q, thick); cx += q } y += thick; h -= thick }
    i = j
  }
}

function build(d: GalaxyData, t: Terrain, k: number): Tree | null {
  const root = t.areaCell[k]!
  if (root < 0) return null
  const n = d.cells.parent.length
  const local = new Map<number, number>(), tr: Tree = { area: k, cell: [], kids: [], count: [], name: [], x: [], y: [], w: [], h: [], head: [], lo: [], hi: [], pairs: [] }
  for (let i = 0; i < n; i++) {
    if (t.cellArea[i] !== k || !d.cells.count[i]) continue
    const p = local.get(d.cells.parent[i]!)
    local.set(i, tr.cell.length); tr.cell.push(i); tr.kids.push([]); tr.count.push(d.cells.count[i]!)
    tr.name.push(d.cells.names[i] || '(files)')
    if (p !== undefined) tr.kids[p]!.push(local.get(i)!)
  }
  tr.cell.forEach((_, i) => tr.kids[i]!.sort((a, b) => tr.count[b]! - tr.count[a]! || a - b))
  // A folder with one child is named with it ("src/core"), so a group is never one of a chain of single boxes.
  tr.cell.forEach((_, i) => { const p = i ? local.get(d.cells.parent[tr.cell[i]!]!)! : -1; if (p > 0 && tr.kids[p]!.length === 1) tr.name[i] = `${tr.name[p]}/${tr.name[i]}` })
  // Leaves in order, then each node's span of them.
  let leaves = 0
  const walk = (i: number) => { tr.lo[i] = leaves; if (!tr.kids[i]!.length) leaves++; else tr.kids[i]!.forEach(walk); tr.hi[i] = leaves }
  walk(0)
  // The layout: the root fills the hull's inscribed box; a folder of several children keeps a header for its name and a margin.
  const [rx, ry, rw, rh] = inscribed(d, t, k)
  tr.x[0] = rx; tr.y[0] = ry; tr.w[0] = rw; tr.h[0] = rh; tr.head[0] = 0
  for (let i = 0; i < tr.cell.length; i++) {
    const ks = tr.kids[i]!
    if (!ks.length) continue
    const m = ks.length > 1 ? 0.012 * Math.min(tr.w[i]!, tr.h[i]!) : 0, hd = ks.length > 1 && i > 0 ? 0.085 * Math.min(tr.w[i]!, tr.h[i]!) : 0
    tr.head[i] = hd
    squarify(ks.map((c) => tr.count[c]!), tr.x[i]! + m, tr.y[i]! + m + hd, tr.w[i]! - 2 * m, tr.h[i]! - 2 * m - hd, (j, x, y, w, h) => { const c = ks[j]!; tr.x[c] = x; tr.y[c] = y; tr.w[c] = w; tr.h[c] = h })
  }
  // The links within the area, between the files holding their ends: a symbol is in the smallest file box that holds its point.
  const N = 48
  const leafBoxes = tr.cell.map((_, i) => i).filter((i) => !tr.kids[i]!.length)
  const r = d.cells.rects, c0 = r[root * 4]!, c1 = r[root * 4 + 1]!, cw = Math.max(1, r[root * 4 + 2]!), ch = Math.max(1, r[root * 4 + 3]!)
  const grid: number[][] = Array.from({ length: N * N }, () => [])
  const cellOf = (i: number) => tr.cell[i]!
  for (const i of leafBoxes) {
    const c = cellOf(i), x0 = Math.floor(((r[c * 4]! - c0) / cw) * N), x1 = Math.floor(((r[c * 4]! + r[c * 4 + 2]! - c0) / cw) * N), y0 = Math.floor(((r[c * 4 + 1]! - c1) / ch) * N), y1 = Math.floor(((r[c * 4 + 1]! + r[c * 4 + 3]! - c1) / ch) * N)
    for (let gy = Math.max(0, y0); gy <= Math.min(N - 1, y1); gy++) for (let gx = Math.max(0, x0); gx <= Math.min(N - 1, x1); gx++) grid[gy * N + gx]!.push(i)
  }
  const seen = new Map<number, number>()
  const leafOf = (s: number): number => {
    let q = seen.get(s)
    if (q !== undefined) return q
    const px = d.positions[s * 2]!, py = d.positions[s * 2 + 1]!
    const gx = Math.min(N - 1, Math.max(0, Math.floor(((px - c0) / cw) * N))), gy = Math.min(N - 1, Math.max(0, Math.floor(((py - c1) / ch) * N)))
    let best = -1, size = Infinity
    for (const i of grid[gy * N + gx]!) {
      const c = cellOf(i)
      if (px >= r[c * 4]! && px <= r[c * 4]! + r[c * 4 + 2]! && py >= r[c * 4 + 1]! && py <= r[c * 4 + 1]! + r[c * 4 + 3]! && r[c * 4 + 2]! * r[c * 4 + 3]! < size) { best = i; size = r[c * 4 + 2]! * r[c * 4 + 3]! }
    }
    seen.set(s, (q = best >= 0 ? tr.lo[best]! : -1))
    return q
  }
  const byPair = new Map<number, number>()
  for (let j = 0; j < d.links.length; j += 2) {
    const a = d.links[j]!, b = d.links[j + 1]!
    if (d.area[a] !== k || d.area[b] !== k) continue
    const la = leafOf(a), lb = leafOf(b)
    if (la < 0 || lb < 0 || la === lb) continue
    const key = Math.min(la, lb) * leaves + Math.max(la, lb)
    byPair.set(key, (byPair.get(key) ?? 0) + 1)
  }
  tr.pairs = [...byPair].sort((p, q) => p[0] - q[0]).map(([key, count]) => [Math.floor(key / leaves), key % leaves, count])
  return tr
}

const treeOf = (d: GalaxyData, t: Terrain, k: number): Tree | null => {
  let m = trees.get(d)
  if (!m) trees.set(d, (m = new Map()))
  if (m.has(k)) return m.get(k)!
  const tr = build(d, t, k)
  // A terrain model older than the area's cells has not numbered them yet; build again with the next one.
  if (tr && t.cellArea.length === d.cells.parent.length) m.set(k, tr)
  return tr
}

/** The areas drawn as groups at this zoom: large ones, loaded, and not yet far enough in for their symbols. */
export const groupedAreas = (d: GalaxyData, t: Terrain, v: View): number[] => d.areas.flatMap((_, k) => (k >= 0 && t.areaCell[k]! >= 0 && d.areas[k]!.count > 0 && (!d.more || d.more.has(k)) && !symbolsDrawn(d, t, v, k) ? [k] : []))

let last: { d: GalaxyData; t: Terrain; key: string; set: GroupSet } | null = null
/**
 * The groups of every large area not drawn as symbols: from each area's root, the biggest group on screen is opened into its children
 * while it is OPEN_PX across and the groups on screen stay within MAX_GROUPS, so the level follows the zoom. A folder of one child is
 * not a group of its own. Deterministic: the same view gives the same groups.
 */
export function groupsOf(d: GalaxyData, t: Terrain, v: View): GroupSet {
  const key = `${v.kx},${v.bx},${v.ky},${v.by},${v.width},${v.height},${d.more ? d.areas.map((_, k) => (d.more!.has(k) ? 1 : 0)).join('') : ''}`
  if (last && last.d === d && last.t === t && last.key === key) return last.set
  const areas = groupedAreas(d, t, v), out: GroupSet = { groups: [], frames: [], bundles: [], areas: new Set(areas) }
  type F = { tr: Tree; i: number; rect: Rect }
  const rectOf = (tr: Tree, i: number) => toScreen(v, tr.x[i]!, tr.y[i]!, tr.w[i]!, tr.h[i]!)
  const onScreen = (q: Rect) => q.left < v.width && q.top < v.height && q.left + q.width > 0 && q.top + q.height > 0
  /** A group counts toward the budget while a part of it that is 12 pixels across shows. */
  const counts = (q: Rect) => Math.min(q.left + q.width, v.width) - Math.max(q.left, 0) >= 12 && Math.min(q.top + q.height, v.height) - Math.max(q.top, 0) >= 12
  const alone = (tr: Tree, i: number) => { while (tr.kids[i]!.length === 1) i = tr.kids[i]![0]!; return i }
  let frontier: F[] = [], shown = 0
  const frames: F[] = []
  for (const k of areas) {
    const tr = treeOf(d, t, k)
    if (!tr) continue
    const i = alone(tr, 0)
    frontier.push({ tr, i, rect: rectOf(tr, i) })
  }
  shown = frontier.filter((f) => counts(f.rect)).length
  const blocked = new Set<F>()
  for (;;) {
    let best: F | null = null
    for (const f of frontier) {
      if (blocked.has(f) || !f.tr.kids[f.i]!.length || !onScreen(f.rect) || Math.min(f.rect.width, f.rect.height) < OPEN_PX) continue
      if (!best || f.rect.width * f.rect.height > best.rect.width * best.rect.height) best = f
    }
    if (!best) break
    const kids = best.tr.kids[best.i]!.map((c) => { const j = alone(best!.tr, c); return { tr: best!.tr, i: j, rect: rectOf(best!.tr, j) } })
    const on = kids.filter((f) => counts(f.rect)).length
    // Opened only to groups big enough to read that hold most of the symbols on screen; else the folder stays one group.
    const readable = kids.filter((f) => onScreen(f.rect) && Math.min(f.rect.width, f.rect.height) >= READ_PX)
    const share = readable.reduce((n, f) => n + f.tr.count[f.i]!, 0) / kids.filter((f) => onScreen(f.rect)).reduce((n, f) => n + f.tr.count[f.i]!, 0)
    if (shown - 1 + on > MAX_GROUPS || readable.length < 1 || share < 0.5) { blocked.add(best); continue }
    shown += on - 1
    frames.push(best)
    frontier = frontier.filter((f) => f !== best).concat(kids)
  }
  const make = (f: F): Group => ({ cell: f.tr.cell[f.i]!, area: f.tr.area, rect: f.rect, count: f.tr.count[f.i]!, name: f.tr.name[f.i]!, head: f.tr.head[f.i]! * Math.abs(v.ky) })
  const live = frontier.filter((f) => onScreen(f.rect))
  out.groups = live.map(make)
  out.frames = frames.filter((f) => f.i > 0 && onScreen(f.rect)).map(make)
  // Bundles between groups: each area's links between files, summed over the groups the files are in.
  const by = new Map<number, number[]>()
  live.forEach((f, g) => { if (!by.has(f.tr.area)) by.set(f.tr.area, []); by.get(f.tr.area)!.push(g) })
  const sums = new Map<number, number>()
  for (const [area, gs] of by) {
    const tr = treeOf(d, t, area)!, order = gs.slice().sort((a, b) => tr.lo[live[a]!.i]! - tr.lo[live[b]!.i]!)
    const find = (leaf: number) => {
      let a = 0, b = order.length - 1
      while (a <= b) { const m = (a + b) >> 1, f = live[order[m]!]!; if (leaf < tr.lo[f.i]!) b = m - 1; else if (leaf >= tr.hi[f.i]!) a = m + 1; else return order[m]! }
      return -1
    }
    for (const [la, lb, count] of tr.pairs) {
      const ga = find(la), gb = find(lb)
      if (ga < 0 || gb < 0 || ga === gb) continue
      const key = Math.min(ga, gb) * live.length + Math.max(ga, gb)
      sums.set(key, (sums.get(key) ?? 0) + count)
    }
  }
  out.bundles = [...sums].map(([key, count]) => ({ from: Math.floor(key / live.length), to: key % live.length, count })).sort((a, b) => b.count - a.count || a.from - b.from || a.to - b.to).slice(0, GROUP_BUNDLES)
  last = { d, t, key, set: out }
  return out
}
