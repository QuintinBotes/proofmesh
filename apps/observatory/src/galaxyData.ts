import { MIN_SITES } from './share'
// Parses the binary galaxy the server builds (see packages/proofmesh/src/query/galaxy.ts). No DOM, so it is testable.
export type GalaxyArea = {
  name: string; count: number
  files: { indexed: number; unsupported: number; excluded: number; failed: number; pending: number }
  calls: { sites: number; unresolved: number }; gaps: Array<[string, number]>
}
export type GalaxyData = {
  snapshotId: string; n: number; links: Uint32Array; degree: Uint32Array; area: Uint16Array; kind: Uint8Array
  /** x, y per symbol, 0 to 65535 within the map's square frame, computed with the snapshot (FR1220). */
  positions: Uint16Array
  kinds: string[]; areas: GalaxyArea[]; names: string[]; files: string[]
  /** Each symbol's file, an index into files (4294967295: none), so a group of files knows its symbols. */
  fileAt?: Uint32Array
  /** The layout's cells, parents first (FR1401): x, y, width and height per cell in the frame's 0 to 65536, its parent (-1 for the root), symbols and path segment ('' for the root and for a directory's own files beside its subdirectories). */
  cells: { rects: Uint16Array; parent: Int32Array; count: Uint32Array; names: string[] }
  /** Each area's hull (#451): x, y per vertex in the frame's 0 to 65535, convex, empty for an area with no symbols. */
  hulls: Uint16Array[]
  /** [from area, to area, type, basis (0 observed, 1 inferred), count] (FR1402); types index relTypes. */
  bundles: Array<[number, number, number, number, number]>; relTypes: string[]
  /**
   * Set while the galaxy is read by area (#424): the page holds the area level, and each area's symbols and cells join the arrays above
   * as that area is asked for (mergeArea). The symbols are listed area by area, so an area's are one run.
   */
  more?: AreaSource
  /** Each area's cell in cells, as the server found it (-1: none). */
  areaCells?: Int32Array
  /** Each area's lowered names, once its payload is in; joined for search when every area is. */
  lowered?: Array<LoweredNames | undefined>
}
export type AreaSource = {
  has: (area: number) => boolean
  /** Asks for the areas not yet held; resolves once they are in. */
  ensure: (areas: number[]) => Promise<void>
  ensureAll: () => Promise<void>
  /** Calls back, soon after areas join the arrays, once for a run of them; returns the way to stop. */
  onLoad: (fn: () => void) => () => void
}

/** An unresolved share at or above this draws a ring round the area. */
export const RING_SHARE = 0.2

/**
 * How much of an area the graph cannot see (FR059): files it did not analyse (unsupported, failed, pending), files excluded
 * by rule, and the unresolved share of its calls. haze is the unanalysed share of the files the area should hold, 1 for an
 * area with no symbols at all; ring marks an area whose calls are mostly unknown.
 */
export function areaFog(a: GalaxyArea): { unanalysed: number; excluded: number; unresolvedShare: number | null; haze: number; ring: boolean } {
  const unanalysed = a.files.unsupported + a.files.failed + a.files.pending
  const unresolvedShare = a.calls.sites >= MIN_SITES ? a.calls.unresolved / a.calls.sites : null
  const haze = a.count === 0 ? (unanalysed > 0 ? 1 : 0) : unanalysed / Math.max(1, a.files.indexed + unanalysed)
  return { unanalysed, excluded: a.files.excluded, unresolvedShare, haze, ring: unresolvedShare !== null && unresolvedShare >= RING_SHARE }
}

function header(buf: ArrayBuffer) {
  const headerLength = new DataView(buf).getUint32(0, true)
  return { h: JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, headerLength))), base: 4 + headerLength + ((4 - ((4 + headerLength) % 4)) % 4) }
}

const cellsOf = (buf: ArrayBuffer, base: number, h: any, count: number, nameBytes: number): GalaxyData['cells'] => ({
  rects: new Uint16Array(buf, base + h.offsets.cell_rects, count * 4), parent: new Int32Array(buf, base + h.offsets.cell_parent, count),
  count: new Uint32Array(buf, base + h.offsets.cell_count, count),
  names: count ? new TextDecoder().decode(new Uint8Array(buf, base + h.offsets.cell_names, nameBytes)).split('\n') : [],
})

export function parseGalaxy(buf: ArrayBuffer, withNames = true): GalaxyData {
  const { h, base } = header(buf)
  return {
    snapshotId: h.snapshot_id, n: h.nodes, kinds: h.kinds, areas: h.areas, files: h.files ?? [],
    links: new Uint32Array(buf, base + h.offsets.links, h.links * 2),
    degree: new Uint32Array(buf, base + h.offsets.degree, h.nodes),
    area: new Uint16Array(buf, base + h.offsets.area, h.nodes),
    kind: new Uint8Array(buf, base + h.offsets.kind, h.nodes),
    positions: new Uint16Array(buf, base + h.offsets.positions, h.nodes * 2),
    names: h.nodes && withNames ? new TextDecoder().decode(new Uint8Array(buf, base + h.offsets.names, h.names_bytes)).split('\n') : [],
    cells: cellsOf(buf, base, h, h.cells, h.cell_names_bytes),
    bundles: h.bundles, relTypes: h.relationship_types, hulls: [],
    fileAt: h.offsets.file === undefined ? undefined : new Uint32Array(buf, base + h.offsets.file, h.nodes),
  }
}

/** The hulls the server sends: per area, the vertex count and then x and y of each. */
function hullsOf(all: Uint16Array): Uint16Array[] {
  const out: Uint16Array[] = []
  for (let at = 0; at < all.length;) { const k = all[at]! * 2; out.push(all.subarray(at + 1, at + 1 + k)); at += 1 + k }
  return out
}

/** The area level of a galaxy (#424): the areas, their bundles and the cells down to each area's own; its symbols come with their areas. */
export function parseOverview(buf: ArrayBuffer): GalaxyData {
  const { h, base } = header(buf)
  return {
    snapshotId: h.snapshot_id, n: h.nodes, kinds: h.kinds, areas: h.areas, files: [], links: new Uint32Array(0),
    degree: new Uint32Array(h.nodes), area: new Uint16Array(h.nodes), kind: new Uint8Array(h.nodes), positions: new Uint16Array(h.nodes * 2), names: new Array(h.nodes).fill(''),
    cells: cellsOf(buf, base, h, h.cells, h.bytes.cell_names), bundles: h.bundles, relTypes: h.relationship_types, areaCells: Int32Array.from(h.area_cells), lowered: [], fileAt: new Uint32Array(h.nodes).fill(NO_FILE), hulls: hullsOf(new Uint16Array(buf, base + h.offsets.hulls, h.bytes.hulls / 2)),
  }
}

/** A symbol with no file among the area's, in fileAt. */
export const NO_FILE = 0xffffffff

/** Undoes the server's front-coding (#425): each name is the first `shared` units of the one before, then its own text. */
export function unfront(shared: Uint8Array, tails: string[]): string[] {
  let prev = ''
  return tails.map((t, i) => (prev = prev.slice(0, shared[i]) + t))
}

/** One area's payload: its symbols, the cells inside it (their parents local, -1 for the area's own cell) and its files. */
export type AreaChunk = { area: number; degree: Uint32Array; links: Uint32Array; kind: Uint8Array; positions: Uint16Array; names: string[]; lowered: LoweredNames | null; files: string[]; /** Each symbol's file, an index into files (NO_FILE: none). */ fileOf: Uint32Array; cells: GalaxyData['cells'] }
export function parseArea(buf: ArrayBuffer, lower = true): AreaChunk {
  const { h, base } = header(buf)
  const names = h.nodes ? unfront(new Uint8Array(buf, base + h.offsets.shared, h.nodes), new TextDecoder().decode(new Uint8Array(buf, base + h.offsets.names, h.bytes.names)).split('\n')) : []
  const files = h.file_count ? unfront(new Uint8Array(buf, base + h.offsets.file_shared, h.file_count), new TextDecoder().decode(new Uint8Array(buf, base + h.offsets.file_names, h.bytes.file_names)).split('\n')) : []
  const held = h.file_wide ? new Uint32Array(buf, base + h.offsets.file, h.nodes) : new Uint16Array(buf, base + h.offsets.file, h.nodes)
  return {
    area: h.area, names, lowered: lower && names.length ? lowerNames(names) : null, files, fileOf: Uint32Array.from(held, (i) => (i === (h.file_wide ? 0xffffffff : 0xffff) ? NO_FILE : i)), links: new Uint32Array(buf, base + h.offsets.links, h.bytes.links / 4),
    degree: new Uint32Array(buf, base + h.offsets.degree, h.nodes), kind: new Uint8Array(buf, base + h.offsets.kind, h.nodes), positions: new Uint16Array(buf, base + h.offsets.positions, h.nodes * 2),
    cells: cellsOf(buf, base, h, h.cells, h.bytes.cell_names),
  }
}

/** Puts an area's payload into the galaxy's arrays, in place: its run of symbols, and its cells after those held, so cell numbers never change. */
export function mergeArea(d: GalaxyData, c: AreaChunk): void {
  let start = 0
  for (let k = 0; k < c.area; k++) start += d.areas[k]!.count
  d.degree.set(c.degree, start); d.kind.set(c.kind, start); d.positions.set(c.positions, start * 2); d.area.fill(c.area, start, start + c.names.length)
  c.names.forEach((n, j) => { d.names[start + j] = n })
  if (d.fileAt) c.fileOf.forEach((f, j) => { d.fileAt![start + j] = f === NO_FILE ? NO_FILE : d.files.length + f })
  d.files = d.files.concat(c.files)
  if (c.links.length) { const links = new Uint32Array(d.links.length + c.links.length); links.set(d.links); links.set(c.links, d.links.length); d.links = links }
  if (d.lowered) d.lowered[c.area] = c.lowered ?? undefined
  const at = d.cells.parent.length, k = c.cells.parent.length
  if (!k) return
  const rects = new Uint16Array((at + k) * 4), parent = new Int32Array(at + k), count = new Uint32Array(at + k)
  rects.set(d.cells.rects); rects.set(c.cells.rects, at * 4); count.set(d.cells.count); count.set(c.cells.count, at); parent.set(d.cells.parent)
  c.cells.parent.forEach((p, j) => { parent[at + j] = p < 0 ? d.areaCells![c.area]! : at + p })
  d.cells = { rects, parent, count, names: d.cells.names.concat(c.cells.names) }
}

/**
 * parseGalaxy for a page without a Web Worker (FR1452): only the names take long, so they are decoded a block at a time,
 * each block ending at a newline, with a pause whenever a slice has run for half the budget.
 */
export async function parseGalaxySliced(buf: ArrayBuffer, budgetMs = 16, pause = () => new Promise<void>((r) => setTimeout(r, 0))): Promise<GalaxyData> {
  const d = parseGalaxy(buf, false), { h, base } = header(buf)
  if (!h.nodes) return d
  const bytes = new Uint8Array(buf, base + h.offsets.names, h.names_bytes), decoder = new TextDecoder(), BLOCK = 1 << 16
  let at = 0, since = performance.now()
  while (at <= bytes.length) {
    const next = at + BLOCK < bytes.length ? bytes.indexOf(10, at + BLOCK) : -1, end = next < 0 ? bytes.length : next
    for (const name of decoder.decode(bytes.subarray(at, end)).split('\n')) d.names.push(name)
    at = end + 1
    if (performance.now() - since >= budgetMs / 2) { await pause(); since = performance.now() }
  }
  return d
}

export type LoweredNames = { text: string; starts: Int32Array }

/** The names lowered and joined by newlines, with where each starts in that text (FR1200). */
export function lowerNames(names: string[]): LoweredNames {
  // Lowering can lengthen a name (İ becomes two code units), so the offsets come from the lowered names.
  const lowered = names.map((n) => n.toLowerCase())
  const starts = new Int32Array(names.length)
  let at = 0
  lowered.forEach((n, i) => { starts[i] = at; at += n.length + 1 })
  return { text: lowered.join('\n'), starts }
}

/** Calls hit with each name number whose lowered name holds q (already lowered), once, in name order: one native substring scan, each hit mapped to its name by binary search. */
export function scanNames({ text: all, starts }: LoweredNames, q: string, hit: (i: number) => void): void {
  for (let at = all.indexOf(q); at >= 0;) {
    let lo = 0, hi = starts.length - 1
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= at) lo = mid; else hi = mid - 1 }
    hit(lo)
    // Skip the rest of this name, so a name that holds the text twice is listed once.
    at = lo + 1 < starts.length ? all.indexOf(q, starts[lo + 1]!) : -1
  }
}

const lowered = new WeakMap<GalaxyData, LoweredNames>()
/** The lowered names of every area, one after another in point order, when each area brought its own (lowered by the worker that parsed it, FR1452). */
function joinLowered(d: GalaxyData): LoweredNames | null {
  const held = d.lowered?.filter((x): x is LoweredNames => !!x)
  if (!held || held.length !== d.areas.filter((a) => a.count).length) return null
  const starts = new Int32Array(d.n)
  let at = 0, k = 0
  for (const p of held) { for (let j = 0; j < p.starts.length; j++) starts[k++] = p.starts[j]! + at; at += p.text.length + 1 }
  return { text: held.map((p) => p.text).join('\n'), starts }
}
/** Indices of points whose qualified name contains the text, case-insensitively, in ascending order; the names are lowered and joined once per galaxy (NFR005). */
export function matchIndices(d: GalaxyData, text: string): number[] {
  const q = text.trim().toLowerCase()
  if (q.length < 2) return []
  let index = lowered.get(d)
  if (!index) {
    index = joinLowered(d) ?? lowerNames(d.names)
    // Names still arriving are lowered again by the next search; only a whole galaxy keeps its index.
    if (!d.more || d.areas.every((a, k) => !a.count || d.more!.has(k))) lowered.set(d, index)
  }
  const out: number[] = []
  scanNames(index, q, (i) => out.push(i))
  return out
}

/** The short name a label shows: the part after the last separator of a qualified name. */
export const shortName = (qualified: string) => qualified.split(/[.:/]/).pop() || qualified

/** Matches in the order search results read best: exact name, then name prefix, then name substring, then qualified name. */
export function rankMatches(d: GalaxyData, indices: number[], text: string): number[] {
  const q = text.trim().toLowerCase()
  const rank = (i: number) => { const n = shortName(d.names[i]!).toLowerCase(); return n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : 3 }
  return indices.map((i) => [rank(i), d.names[i]!, i] as const).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)).map((x) => x[2])
}

const files = (a: GalaxyArea) => a.files.indexed + a.files.unsupported + a.files.excluded + a.files.failed + a.files.pending

/** Areas with no symbols, largest first: up to max drawn one by one, the rest counted together (FR059). */
export function ghostAreas(areas: GalaxyArea[], max: number): { shown: GalaxyArea[]; rest: { areas: number; files: number } } {
  const ghosts = areas.filter((a) => a.count === 0).sort((a, b) => files(b) - files(a) || (a.name < b.name ? -1 : 1))
  const rest = ghosts.slice(max)
  return { shown: ghosts.slice(0, max), rest: { areas: rest.length, files: rest.reduce((n, a) => n + files(a), 0) } }
}

/** The legend's areas: by size, or while searching by matches, at most limit of them; total counts every area it could list (FR058). */
export function legendAreas(d: GalaxyData, matches: number[], limit: number): { shown: Array<{ index: number; name: string; count: number }>; total: number } {
  const counts = matches.length ? new Map<number, number>() : null
  if (counts) for (const i of matches) counts.set(d.area[i]!, (counts.get(d.area[i]!) ?? 0) + 1)
  const all = counts
    ? [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([index, count]) => ({ index, name: d.areas[index]!.name, count }))
    : d.areas.map((a, index) => ({ index, name: a.name, count: a.count })).filter((a) => a.count > 0)
  return { shown: all.slice(0, limit), total: all.length }
}

const GENERIC = new Set(['src', 'lib', 'source', 'sources', 'app', 'main', 'test', 'tests'])
/**
 * An area's label: its last directory, with its parent when that directory is a generic name such as src (B20). Given the areas that share
 * its last directory, it is the shortest path suffix none of them shares, so app/models and spec/models do not both read "models" (#516).
 */
export function areaLabel(area: string, same: readonly string[] = []): string {
  const parts = area.split('/'), tail = (p: string[], k: number) => p.slice(-k).join('/')
  let n = GENERIC.has(parts[parts.length - 1]!) && parts.length > 1 ? 2 : 1
  while (n < parts.length && same.some((o) => o !== area && tail(o.split('/'), n) === tail(parts, n))) n++
  return tail(parts, n)
}
const labelled = new WeakMap<readonly GalaxyArea[], string[]>()
/** Each area's label, unique among the areas where the path allows; made once per list of areas. */
export function areaLabels(areas: readonly GalaxyArea[]): string[] {
  let held = labelled.get(areas)
  if (!held) {
    const last = (n: string) => n.slice(n.lastIndexOf('/') + 1), byLast = new Map<string, string[]>()
    for (const { name } of areas) byLast.set(last(name), [...(byLast.get(last(name)) ?? []), name])
    held = areas.map(({ name }) => areaLabel(name, byLast.get(last(name))))
    labelled.set(areas, held)
  }
  return held
}
