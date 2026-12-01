// The Terrain's model (FR1400 to FR1407): which cell each area is, the bundles between areas, and what a given zoom draws and
// labels. Pure, no DOM, so it is testable; Terrain.tsx draws what it returns. The layout is a force layout clustered by area (#451):
// an area's cell is the box of its symbols, and its hull is the soft outline Terrain.tsx draws round them.
import { areaFog, areaLabels, shortName, type GalaxyArea, type GalaxyData } from './galaxyData'
import { MIN_SITES } from './share'
import { plural } from './plural'
import type { Group, GroupSet } from './terrainGroups'

/** The frame's side in layout units: cells and positions are 0 to 65536 on each axis. */
export const FRAME = 65536
/** An area this many pixels or more on both sides shows its label (FR1404). */
export const LABEL_PX = 26
/** An area with more than this share of its calls unresolved is hatched (FR1405). */
export const HATCH_SHARE = 0.04
/** At most this many bundles are drawn between areas at rest, plus every inferred one (FR1402). */
export const DRAWN_BUNDLES = 12
/** Bound the number of curves submitted to the renderer when zoom reveals a dense area (#515). */
export const DRAWN_SYMBOL_LINKS = 2048
export const SYMBOL = '#aab4c8', MATCH = '#ffd36e'
export const STROKE = { observed: '#7fd4ff', inferred: '#c79bff' } as const
/** An area's colour as red, green and blue in 0 to 1 (k is its index, largest area first): golden-angle hues keep neighbours apart, and colour only tells areas apart, never carries a meaning (FR057). */
export function areaRGB(k: number): [number, number, number] {
  const h = ((205 + k * 137.508) % 360) / 60, s = 0.7, l = 0.64, c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h % 2) - 1)), m = l - c / 2
  const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x]
  return [r + m, g + m, b + m]
}
export const areaCss = (k: number, alpha = 1) => `rgba(${areaRGB(k).map((v) => Math.round(v * 255)).join()},${alpha})`
/** A hub's point is up to this many times a quiet symbol's. */
export const HUB = 2.4
/** Ghost areas hold files but no symbols, so they have no cell in the layout; they sit in a row below it (FR1405). */
export const GHOSTS = 10, GHOST_Y = FRAME * 1.04, GHOST_SIDE = FRAME * 0.06

/** A directed pair of areas and the relationships from one to the other, by basis and type. */
export type Pair = { from: number; to: number; observed: number; inferred: number; types: Array<{ type: string; observed: number; inferred: number }> }
export type Terrain = {
  /** Each area's cell, or -1 for an area with no symbols, which has none and is drawn as a ghost. */
  areaCell: Int32Array
  /** Each cell's area, or -1 for the root and directories above the areas. */
  cellArea: Int32Array
  /** Each cell's depth below its area (the area's cell is 0), or -1 above the areas. */
  cellDepth: Int16Array
  isFile: Uint8Array
  /** Each cell's path; a directory's own files share their directory's path. */
  paths: string[]
  pairs: Pair[]
}

export function terrainOf(d: GalaxyData): Terrain {
  const { parent, names } = d.cells
  const n = parent.length
  const paths: string[] = new Array(n), kids = new Uint32Array(n), own = new Int32Array(n).fill(-1)
  for (let i = 0; i < n; i++) {
    const p = parent[i]!
    paths[i] = p < 0 ? '' : names[i] ? (paths[p] ? `${paths[p]}/${names[i]}` : names[i]!) : paths[p]!
    if (p >= 0) { kids[p]!++; if (!names[i]) own[p] = i }
  }
  const byPath = new Map<string, number>()
  for (let i = 0; i < n; i++) if (names[i] || parent[i]! < 0) byPath.set(paths[i]!, i)
  // An area of fewer than two directories holds only the files directly in it: its directory's own files when it also has subdirectories.
  const areaCell = new Int32Array(d.areas.length).fill(-1)
  d.areas.forEach((a, k) => {
    if (!a.count) return
    const path = a.name === '(root)' ? '' : a.name
    const at = byPath.get(path)
    if (at === undefined) return
    areaCell[k] = path.split('/').length < 2 && own[at]! >= 0 ? own[at]! : at
  })
  const cellArea = new Int32Array(n).fill(-1), cellDepth = new Int16Array(n).fill(-1), isFile = new Uint8Array(n)
  areaCell.forEach((c, k) => { if (c >= 0) { cellArea[c] = k; cellDepth[c] = 0 } })
  for (let i = 0; i < n; i++) {
    if (!kids[i]) isFile[i] = 1
    const p = parent[i]!
    if (cellArea[i]! < 0 && p >= 0 && cellArea[p]! >= 0) { cellArea[i] = cellArea[p]!; cellDepth[i] = cellDepth[p]! + 1 }
  }
  const byPair = new Map<number, Pair>()
  for (const [from, to, type, basis, count] of d.bundles) {
    const key = from * d.areas.length + to
    let p = byPair.get(key)
    if (!p) byPair.set(key, (p = { from, to, observed: 0, inferred: 0, types: [] }))
    let t = p.types.find((x) => x.type === d.relTypes[type])
    if (!t) p.types.push((t = { type: d.relTypes[type]!, observed: 0, inferred: 0 }))
    if (basis) { p.inferred += count; t.inferred += count } else { p.observed += count; t.observed += count }
  }
  const pairs = [...byPair.values()].sort((a, b) => b.observed + b.inferred - a.observed - a.inferred || a.from - b.from || a.to - b.to)
  for (const p of pairs) p.types.sort((a, b) => b.observed + b.inferred - a.observed - a.inferred || (a.type < b.type ? -1 : 1))
  return { areaCell, cellArea, cellDepth, isFile, paths, pairs }
}

/** A stroke the Terrain draws: one basis of one pair. */
export type Stroke = { pair: Pair; basis: 'observed' | 'inferred'; count: number }
/**
 * The bundles drawn (FR1402): at rest the DRAWN_BUNDLES strongest observed ones and every inferred one; while the pointer rests on an
 * area, every bundle into or out of it as well. Each pair is one solid stroke for its observed relationships and one dashed for its inferred.
 */
export function drawnStrokes(pairs: Pair[], hover: number | null): Stroke[] {
  const strongest = new Set(pairs.filter((p) => p.observed).sort((a, b) => b.observed - a.observed || a.from - b.from || a.to - b.to).slice(0, DRAWN_BUNDLES))
  const out: Stroke[] = []
  for (const p of pairs) {
    const touched = hover !== null && (p.from === hover || p.to === hover)
    if (p.observed && (strongest.has(p) || touched)) out.push({ pair: p, basis: 'observed', count: p.observed })
    if (p.inferred) out.push({ pair: p, basis: 'inferred', count: p.inferred })
  }
  return out
}

/** Link offsets in payload order. Keep the lit symbol's links first in the budget, then sample the rest evenly. */
export function drawnSymbolLinks(links: Uint32Array, shown: (i: number) => boolean, focus = -1): number[] {
  const counts = [0, 0]
  for (let j = 0; j < links.length; j += 2) {
    const a = links[j]!, b = links[j + 1]!
    if (shown(a) && shown(b)) counts[Number(a === focus || b === focus)]!++
  }
  const lit = Math.min(counts[1]!, DRAWN_SYMBOL_LINKS)
  const quota = [Math.min(counts[0]!, DRAWN_SYMBOL_LINKS - lit), lit]
  const progress = [0, 0], out: number[] = []
  for (let j = 0; j < links.length; j += 2) {
    const a = links[j]!, b = links[j + 1]!
    if (!shown(a) || !shown(b)) continue
    const group = Number(a === focus || b === focus)
    progress[group]! += quota[group]!
    if (progress[group]! < counts[group]!) continue
    progress[group]! -= counts[group]!
    out.push(j)
  }
  return out
}

/** A bundle in words, with its direction and each basis's count, for its tooltip and its row in the lists (FR057). */
export function pairText(d: GalaxyData, p: Pair): string {
  const counts = [p.observed ? `${p.observed.toLocaleString('en')} observed` : '', p.inferred ? `${p.inferred.toLocaleString('en')} inferred` : ''].filter(Boolean).join(', ')
  return `${d.areas[p.from]!.name} → ${d.areas[p.to]!.name}: ${counts} (${p.types.map((t) => `${t.type} ${(t.observed + t.inferred).toLocaleString('en')}`).join(', ')})`
}

/** Whether an area is hatched for unresolved calls, and whether it holds files the graph could not analyse (FR1405). */
export function coverageOf(a: GalaxyArea): { hatched: boolean; ghost: boolean; text: string } {
  const f = areaFog(a)
  const hatched = a.calls.sites >= MIN_SITES ? a.calls.unresolved / a.calls.sites > HATCH_SHARE : false
  const parts = [
    ...(hatched ? [`${Math.round((a.calls.unresolved / a.calls.sites) * 100)}% of ${a.calls.sites.toLocaleString('en')} calls unresolved`] : []),
    ...(f.unanalysed ? [`${f.unanalysed.toLocaleString('en')} file${f.unanalysed === 1 ? '' : 's'} not analysed`] : []),
    ...(f.excluded ? [`${f.excluded.toLocaleString('en')} excluded`] : []),
  ]
  const why = a.gaps.map(([reason, k]) => `${reason} ${k.toLocaleString('en')}`).join(', ')
  return { hatched, ghost: f.unanalysed > 0, text: parts.length ? `${a.name}: ${parts.join(', ')}${why ? ` (${why})` : ''}` : '' }
}

/** Layout units to screen pixels: x * kx + bx, y * ky + by. A negative k flips that axis. */
export type View = { kx: number; bx: number; ky: number; by: number; width: number; height: number }
export type Rect = { left: number; top: number; width: number; height: number }
export const toScreen = (v: View, x: number, y: number, w: number, h: number): Rect => {
  const x0 = x * v.kx + v.bx, x1 = (x + w) * v.kx + v.bx, y0 = y * v.ky + v.by, y1 = (y + h) * v.ky + v.by
  return { left: Math.min(x0, x1), top: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) }
}
export const cellRect = (d: GalaxyData, v: View, c: number) => { const r = d.cells.rects; return toScreen(v, r[c * 4]!, r[c * 4 + 1]!, r[c * 4 + 2]!, r[c * 4 + 3]!) }
/** Where the ghost row starts: a little below the symbols' own box (the root cell's), at most GHOST_Y. */
export const ghostTop = (d: GalaxyData) => Math.min(GHOST_Y, (d.cells.count.length && d.cells.rects[2] ? d.cells.rects[1]! + d.cells.rects[3]! : FRAME) + FRAME * 0.04)
/** The i-th ghost area's box on screen, in the row below the layout. */
export const ghostRect = (d: GalaxyData, v: View, i: number) => toScreen(v, ghostLeft(d) + i * GHOST_SIDE * 1.25, ghostTop(d), GHOST_SIDE, GHOST_SIDE)
/** The ghost row starts under the symbols' left edge. */
export const ghostLeft = (d: GalaxyData) => (d.cells.count.length && d.cells.rects[2] ? d.cells.rects[0]! : FRAME * 0.01)

/** The hull of an area in layout units: x, y per vertex; empty when it has fewer than three symbols. */
export const hullOf = (d: GalaxyData, k: number): Uint16Array => d.hulls?.[k] ?? new Uint16Array(0)
/** The hull on screen, as x, y pairs. */
export function hullScreen(d: GalaxyData, v: View, k: number): number[] {
  const h = hullOf(d, k), out: number[] = []
  for (let i = 0; i < h.length; i += 2) out.push(h[i]! * v.kx + v.bx, h[i + 1]! * v.ky + v.by)
  return out
}
/** An area's centre in layout units: its hull's centre of area, else the middle of its cell. */
export function areaCentre(d: GalaxyData, t: Terrain, k: number): [number, number] {
  const h = hullOf(d, k)
  if (h.length >= 6) {
    let a = 0, cx = 0, cy = 0
    for (let i = 0; i < h.length; i += 2) {
      const j = (i + 2) % h.length, w = h[i]! * h[j + 1]! - h[j]! * h[i + 1]!
      a += w; cx += (h[i]! + h[j]!) * w; cy += (h[i + 1]! + h[j + 1]!) * w
    }
    if (a) return [cx / (3 * a), cy / (3 * a)]
  }
  const c = t.areaCell[k]!, r = d.cells.rects
  return c < 0 ? [0, 0] : [r[c * 4]! + r[c * 4 + 2]! / 2, r[c * 4 + 1]! + r[c * 4 + 3]! / 2]
}

const spacings = new WeakMap<GalaxyData, number>()
/**
 * The distance between neighbouring symbols in layout units, about: the hulls hold the symbols about as densely as the layout packs
 * them, so it is the square root of the area they cover per symbol, less a little.
 */
export function spacingOf(d: GalaxyData): number {
  let s = spacings.get(d)
  if (s !== undefined) return s
  let covered = 0
  for (const h of d.hulls ?? []) for (let i = 0; i < h.length; i += 2) { const j = (i + 2) % h.length; covered += h[i]! * h[j + 1]! - h[j]! * h[i + 1]! }
  s = d.n && covered ? Math.sqrt(Math.abs(covered) / 2 / d.n) * 0.9 : FRAME / Math.sqrt(Math.max(1, d.n))
  spacings.set(d, s)
  return s
}
/** The distance between neighbouring symbols on screen, about. */
export const symbolSide = (d: GalaxyData, v: View) => spacingOf(d) * Math.abs(v.kx)
/** A quiet symbol's drawn diameter in pixels: about half the spacing, never lost at the overview or a blot close up. */
export const dotPx = (side: number) => Math.min(8, Math.max(1.8, side * 0.45))
/** How many times a quiet symbol's diameter a symbol is drawn: hubs are bigger, by their degree against the largest, on a log scale. */
export const sizeOf = (degree: number, top: number) => 1 + (HUB - 1) * (top > 0 ? Math.log(1 + degree) / Math.log(1 + top) : 0)
/** Symbols are named once they are this many pixels apart (FR1404). */
export const SYMBOL_LABEL_PX = 14

/** A search with up to this many matches draws each at full size and opacity; more are thinned as they grow (#525). */
export const CLEAR_MATCHES = 100
/** How a match is drawn when `count` symbols match: its size against a quiet symbol's, its smallest and largest size in pixels, and its opacity. A broad search draws small, translucent marks so that they do not merge into masses over the map. */
export function matchLook(count: number, minClear = 9): { scale: number; minPx: number; maxPx: number; alpha: number } {
  const f = Math.min(1, Math.sqrt(CLEAR_MATCHES / Math.max(1, count)))
  return { scale: 1 + 0.5 * f, minPx: 2.5 + (minClear - 2.5) * f, maxPx: 3 + 27 * f, alpha: 0.45 + 0.55 * f }
}

export type Label = { key: string; kind: 'area' | 'file' | 'symbol' | 'group' | 'frame'; text: string; /** A group's count, in smaller type under or after its name. */ sub?: string; title: string; left: number; top: number; width: number; height: number; index: number; /** A symbol's label: where its point is on screen. */ at?: [number, number]; /** The box is centred on its left plus half its width, and drawn so. */ centred: boolean }
const CHAR_PX = 7, LINE_PX = 16
/** The gap kept round an area's label, in pixels, so neighbours' labels do not touch. */
const AREA_GAP_X = 6, AREA_GAP_Y = 4
export type LabelOptions = { max?: number; /** The filter chip is up, at the top middle. */ chip?: boolean; /** Cells to name by their own text, such as the file the palette opened. */ cells?: number[]; /** The symbols to name first, such as the one the pointer rests on and its neighbours. */ pinned?: number[]; /** The groups a large area is drawn as, named by their folder or file; the area's own name moves to its edge. */ groups?: GroupSet; /** The drawn symbols, busiest first; asked for only when symbols are far enough apart to be named. */ hubs?: Uint32Array | (() => Uint32Array) }

/**
 * The labels a view shows (FR1404): every area whose box is LABEL_PX or more on both sides, at the middle of its hull, kept in view while
 * any of it is; then, once the symbols are SYMBOL_LABEL_PX apart, the visible symbols' names beside their points, the hubs first and
 * more of them as the zoom grows. A label that would overlap one already placed, or an area too small, is left to the tooltip and the table.
 * Areas come first, largest first.
 */
export function labels(d: GalaxyData, t: Terrain, v: View, o: LabelOptions = {}): Label[] {
  const max = o.max ?? 400, placed: Label[] = []
  // The controls over the map keep their ground: the Graph and Table switch, the zoom buttons and the filter chip.
  const blocked = [{ left: 8, top: 8, width: 150, height: 48 }, { left: v.width - 60, top: 8, width: 56, height: 140 }, ...(o.chip ? [{ left: v.width / 2 - 190, top: 8, width: 380, height: 48 }] : [])]
  const clash = (l: Rect, q: Rect) => l.left < q.left + q.width && q.left < l.left + l.width && l.top < q.top + q.height && q.top < l.top + l.height
  // Area labels keep a gap round them (#517): they are bold and have a halo, so boxes that merely touch read as overlapping.
  const padded = (l: Label): Rect => (l.kind === 'area' ? { left: l.left - AREA_GAP_X, top: l.top - AREA_GAP_Y, width: l.width + 2 * AREA_GAP_X, height: l.height + 2 * AREA_GAP_Y } : l)
  const free = (l: Label) => !placed.some((q) => clash(padded(l), q)) && !blocked.some((q) => clash(l, q))
  const onScreen = (r: Rect) => r.left < v.width && r.top < v.height && r.left + r.width > 0 && r.top + r.height > 0
  d.areas.forEach((a, k) => {
    const c = t.areaCell[k]!
    if (c < 0) return
    const r = cellRect(d, v, c)
    if (r.width < LABEL_PX || r.height < LABEL_PX || !onScreen(r)) return
    const text = `${areaLabels(d.areas)[k]!.replace(/ /g, ' ')} ${a.count.toLocaleString('en')}`, width = text.length * CHAR_PX + 8
    const [lx, ly] = areaCentre(d, t, k)
    // The middle of the hull, pulled into view while some of the hull is in view, so a name stays beside the code being read.
    const inL = Math.max(r.left, 0), inR = Math.min(r.left + r.width, v.width), inT = Math.max(r.top, 0), inB = Math.min(r.top + r.height, v.height)
    const x0 = inL + width / 2 + 6, x1 = inR - width / 2 - 6, y0 = inT + LINE_PX, y1 = inB - LINE_PX
    const cx = x0 <= x1 ? Math.min(x1, Math.max(x0, lx * v.kx + v.bx)) : (inL + inR) / 2
    const cy = y0 <= y1 ? Math.min(y1, Math.max(y0, ly * v.ky + v.by)) : (inT + inB) / 2
    const at: Label = { key: `a${k}`, kind: 'area', text, title: a.name, left: cx - width / 2, top: cy - LINE_PX / 2, width, height: LINE_PX, index: k, centred: true }
    // At the middle of the hull, else under it, else over it, so an area crowded by its neighbours is still named.
    const fit = [...(o.groups?.areas.has(k) ? [] : [at]), { ...at, top: r.top + r.height + 3 }, { ...at, top: r.top - LINE_PX - 3 }].find((l) => l.top >= 0 && l.top + l.height <= v.height && free(l))
    if (fit) placed.push(fit)
  })
  // A group is named by its folder or file, the count under it when there is room, the name cut to its box; a frame (an opened folder) by
  // its name in its header. A label that would collide with one placed is left out.
  const nameGroup = (g: Group, frame: boolean) => {
    const q = g.rect, x0 = Math.max(q.left, 0), x1 = Math.min(q.left + q.width, v.width), y0 = Math.max(q.top, 0), y1 = Math.min(q.top + q.height, v.height)
    const room = Math.floor((x1 - x0 - 8) / CHAR_PX)
    if (room < 6 || y1 - y0 < LINE_PX) return
    const text = g.name.length <= room ? g.name : `${g.name.slice(0, room - 1)}…`
    const count = g.count.toLocaleString('en'), two = !frame && y1 - y0 >= 2 * LINE_PX + 4
    const sub = frame ? undefined : two || text.length + 1 + count.length <= room ? count : undefined
    const width = Math.max(text.length, two || !sub ? 0 : text.length + 1 + count.length) * CHAR_PX + 8, height = two ? 2 * LINE_PX : LINE_PX
    const l: Label = { key: `${frame ? 'f' : 'g'}${g.cell}`, kind: frame ? 'frame' : 'group', text, sub, title: `${g.name}: ${count}`, width, height, index: g.cell, centred: !frame, left: frame ? x0 + 4 : (x0 + x1) / 2 - width / 2, top: frame ? y0 + 1 : (y0 + y1) / 2 - height / 2 }
    if (free(l)) placed.push(l)
  }
  for (const f of o.groups?.frames ?? []) if (f.head >= 11) nameGroup(f, true)
  for (const g of [...(o.groups?.groups ?? [])].sort((x, y) => y.count - x.count || x.cell - y.cell)) nameGroup(g, false)
  for (const c of o.cells ?? []) {
    const r = cellRect(d, v, c), text = d.cells.names[c] || t.paths[c]!
    if (!onScreen(r)) continue
    const l: Label = { key: `c${c}`, kind: 'file', text, title: t.paths[c]!, left: r.left, top: Math.max(r.top - LINE_PX - 2, 2), width: text.length * CHAR_PX + 8, height: LINE_PX, index: c, centred: false }
    if (free(l)) placed.push(l)
  }
  const side = symbolSide(d, v)
  const hubs = typeof o.hubs === 'function' ? o.hubs() : o.hubs
  const top = hubs?.length ? d.degree[hubs[0]!]! : 0
  const named = new Set<number>()
  const tryPoint = (i: number) => {
    if (!d.names[i] || named.has(i)) return
    const x = d.positions[i * 2]! * v.kx + v.bx, y = d.positions[i * 2 + 1]! * v.ky + v.by
    if (x < 0 || y < 0 || x > v.width || y > v.height) return
    const text = shortName(d.names[i]!), w = text.length * CHAR_PX + 8, r = (sizeOf(d.degree[i]!, top) * dotPx(side)) / 2
    const base = { key: `s${i}`, kind: 'symbol' as const, text, title: d.names[i]!, width: w, height: LINE_PX, index: i, at: [x, y] as [number, number] }
    // Beside the point first, then under it, then on its other side.
    for (const l of [{ ...base, left: x + r + 3, top: y - LINE_PX / 2, centred: false }, { ...base, left: x - w / 2, top: y + r + 1, centred: true }, { ...base, left: x - r - 3 - w, top: y - LINE_PX / 2, centred: false }]) {
      if (free(l)) { placed.push(l); named.add(i); return }
    }
  }
  for (const i of o.pinned ?? []) if (placed.length < max) tryPoint(i)
  if (side < SYMBOL_LABEL_PX) return placed
  if (!hubs) return placed
  // The share of the visible symbols named grows with the spacing: a few at SYMBOL_LABEL_PX, all by four times that.
  const share = Math.min(1, ((side - SYMBOL_LABEL_PX) / (3 * SYMBOL_LABEL_PX)) ** 2 + 0.02)
  const inView = (i: number) => { const x = d.positions[i * 2]! * v.kx + v.bx, y = d.positions[i * 2 + 1]! * v.ky + v.by; return x >= 0 && y >= 0 && x <= v.width && y <= v.height }
  let visible = 0
  for (let j = 0; j < hubs.length; j++) if (inView(hubs[j]!)) visible++
  const budget = Math.ceil(visible * share)
  for (let j = 0, seen = 0; j < hubs.length && placed.length < max && seen < budget; j++) {
    // A large area drawn as groups has no symbols to name yet.
    if (!inView(hubs[j]!) || o.groups?.areas.has(d.area[hubs[j]!]!)) continue
    seen++
    tryPoint(hubs[j]!)
  }
  return placed
}

/** Which symbols each symbol is linked to, either way round: starts[i] to starts[i + 1] in list. Rebuilt when more links have arrived (#424). */
export type Adjacency = { starts: Uint32Array; list: Uint32Array }
const adjacencies = new WeakMap<GalaxyData, Adjacency & { links: number }>()
export function adjacency(d: GalaxyData): Adjacency {
  const held = adjacencies.get(d)
  if (held && held.links === d.links.length) return held
  const starts = new Uint32Array(d.n + 1), m = d.links.length / 2
  for (let j = 0; j < m * 2; j++) starts[d.links[j]! + 1]!++
  for (let i = 0; i < d.n; i++) starts[i + 1]! += starts[i]!
  const at = starts.slice(0, d.n), list = new Uint32Array(m * 2)
  for (let j = 0; j < m; j++) { const a = d.links[j * 2]!, b = d.links[j * 2 + 1]!; list[at[a]!++] = b; list[at[b]!++] = a }
  const built = { starts, list, links: d.links.length }
  adjacencies.set(d, built)
  return built
}

/** The area whose hull holds a layout position, or -1; an area too small for a hull is a disc of RADIUS_PX around its centre. */
export function areaAt(d: GalaxyData, t: Terrain, v: View, x: number, y: number): number {
  const lx = (x - v.bx) / v.kx, ly = (y - v.by) / v.ky
  let best = -1, bestSize = Infinity
  d.areas.forEach((a, k) => {
    if (!a.count || t.areaCell[k]! < 0) return
    const h = hullOf(d, k), c = t.areaCell[k]!, r = d.cells.rects
    let inside = false
    if (h.length >= 6) {
      for (let i = 0, j = h.length - 2; i < h.length; j = i, i += 2) {
        const xi = h[i]!, yi = h[i + 1]!, xj = h[j]!, yj = h[j + 1]!
        if ((yi > ly) !== (yj > ly) && lx < ((xj - xi) * (ly - yi)) / (yj - yi) + xi) inside = !inside
      }
    } else {
      const [cx, cy] = areaCentre(d, t, k)
      inside = Math.hypot((lx - cx) * v.kx, (ly - cy) * v.ky) <= RADIUS_PX
    }
    const size = r[c * 4 + 2]! * r[c * 4 + 3]!
    if (inside && size < bestSize) { best = k; bestSize = size }
  })
  return best
}
/** The radius of the disc an area too small for a hull is drawn as, in pixels. */
export const RADIUS_PX = 14

/** The Terrain's one-line summary: the areas, how many bundles are drawn of how many in all (FR1402), and areas holding only files the graph cannot see, never counted as empty (FR059). */
export function terrainSummary(g: GalaxyData, pairs: Pair[], drawn: number): string {
  const seen = g.areas.filter((a) => a.count > 0).length, hidden = g.areas.length - seen
  return `${plural(g.n, 'symbol')} in ${plural(seen, 'area')}; ${drawn} of ${plural(pairs.length, 'bundle')} between areas drawn${hidden ? `; ${hidden} more area${hidden === 1 ? ' holds' : 's hold'} files the graph cannot see` : ''}. Search, zoom into an area, or open a bundle.`
}

/** An area of more symbols than this is drawn as clusters until its symbols are DETAIL_PX apart (#527); a smaller one always draws its symbols. */
export const LARGE_AREA = 300
/** Symbols of a large area are drawn once they are this many pixels apart, about, in the area's own cell. */
export const DETAIL_PX = 24

/** Whether the symbols of an area are drawn at this zoom, or the clusters stand for them; a large area's spacing is its cell's, not the map's. */
export function symbolsDrawn(d: GalaxyData, t: Terrain, v: View, k: number): boolean {
  const a = d.areas[k]!, c = t.areaCell[k]!
  if (a.count <= LARGE_AREA || c < 0) return true
  const r = cellRect(d, v, c)
  return Math.sqrt((r.width * r.height) / a.count) >= DETAIL_PX
}
