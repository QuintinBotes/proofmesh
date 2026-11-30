/**
 * The Terrain's force layout (FR1220, #451): symbols are nodes, resolved relationships are springs that pull linked code together,
 * and every area is a cluster, a soft disc its symbols are held inside. A fixed seed (a hash of each symbol's name), a fixed number
 * of ticks and only arithmetic that IEEE 754 rounds the same everywhere (+ - * / and sqrt, no pow, sin or exp), so one snapshot
 * gives the same bytes on every machine and run. The areas are placed first, as circles drawn together by the bundles between
 * them and kept apart by their sizes; then every symbol is relaxed inside its own area, with the links across areas pulling it
 * toward the side that faces its neighbour.
 */
const LAYOUT_SCALE = 65536

export type ForceInput = {
  /** Each symbol's area, and its name: symbols are listed area by area, each by name, as the Galaxy lists them. */
  area: number[] | Uint16Array; names: string[]
  areas: number
  /** Each symbol's file, when known: the symbols of a file start together. */
  files?: string[]
  /** Each area's name, which fixes the direction it is placed in; the number of the area when not given. */
  areaNames?: string[]
  /** Resolved links as pairs of symbol indices, flat. */
  links: number[] | Uint32Array
  /** [from area, to area, type, basis, count], as the Galaxy's bundles. */
  bundles: Array<[number, number, number, number, number]>
}

/** FNV-1a over UTF-16 units: a symbol's seed depends on its own name only, so a symbol keeps its start when others come and go. */
function fnv(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  return h >>> 0
}
/** mulberry32. */
function random(seed: number) {
  let a = seed >>> 0
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
/** A point in the unit disc, by rejection, so no trigonometry is needed. */
function inDisc(rnd: () => number): [number, number] {
  for (;;) { const x = rnd() * 2 - 1, y = rnd() * 2 - 1; if (x * x + y * y <= 1) return [x, y] }
}

/** The distance between two symbols at rest, in layout units before the frame is fitted; an area of n symbols is a disc of radius about 0.55 * sqrt(n). */
const SPACING = 1, RADIUS = 0.55, GAP = 1.2
/** A file's symbols start in a cloud of this radius times the square root of their number, are held to their start by a spring of this strength, and never get further from it than MOVE, which bounds how far a symbol can be from where it was in an earlier snapshot. */
const FILE = 0.5, HOLD = 0.3, MOVE = 1.4
/** The ticks of the symbol pass: fixed by the size, so a snapshot's layout never depends on the machine. */
export const ticksFor = (n: number, links: number) => Math.max(60, Math.min(240, Math.round(4e7 / (n * 6 + links * 2 + 1))))

/** Where each symbol sits, x then y per symbol, 0 to 65535, in the unit square's frame. */
export function forceLayout(o: ForceInput): Uint16Array {
  const n = o.names.length, A = o.areas
  const out = new Uint16Array(n * 2)
  if (!n) return out
  const count = new Int32Array(A)
  for (let i = 0; i < n; i++) count[o.area[i]!]!++
  const radius = new Float64Array(A)
  for (let k = 0; k < A; k++) radius[k] = count[k] ? RADIUS * Math.sqrt(count[k]!) + 2 : 0
  const cx = new Float64Array(A), cy = new Float64Array(A)

  // 1. The areas as circles, placed one after another, largest first (areas are listed largest first): each starts at the middle of the
  // areas it has bundles with and moves out along a direction its own name fixes, wider than tall as a screen is, to the first free
  // place. Placing is a walk, not a simulation, and the direction does not depend on the sizes, so a few symbols more or fewer move an
  // area by little, never by a rearrangement of the map (#48 stability).
  const live: number[] = []
  for (let k = 0; k < A; k++) if (count[k]) live.push(k)
  const pull = new Map<number, number>()
  for (const [f, t, , , c] of o.bundles) if (count[f] && count[t]) { const key = f < t ? f * A + t : t * A + f; pull.set(key, (pull.get(key) ?? 0) + c) }
  const partners: Array<Array<[number, number]>> = Array.from({ length: A }, () => [])
  for (const [key, c] of [...pull].sort((a, b) => a[0] - b[0])) { const a = Math.floor(key / A), b = key % A; partners[a]!.push([b, Math.log(1 + c)]); partners[b]!.push([a, Math.log(1 + c)]) }
  const put: number[] = [], placedAt = new Uint8Array(A)
  const free = (k: number, x: number, y: number) => { for (const j of put) { const dx = x - cx[j]!, dy = y - cy[j]!, min = radius[k]! + radius[j]! + GAP; if (dx * dx + dy * dy < min * min) return false } return true }
  for (const k of live) {
    let tx = 0, ty = 0, w = 0
    for (const [j, v] of partners[k]!) if (placedAt[j]) { tx += cx[j]! * v; ty += cy[j]! * v; w += v }
    if (w) { tx /= w; ty /= w }
    const [dx, dy] = inDisc(random(fnv(o.areaNames?.[k] ?? String(k)))), len = Math.sqrt(dx * dx + dy * dy) + 1e-9, ux = dx / len, uy = (dy / len) * 0.62
    // Outward from the middle in steps of a fifth of a symbol's spacing, to the first place with room.
    let t = 0
    while (!free(k, tx + ux * t, ty + uy * t)) t += 0.2
    cx[k] = tx + ux * t; cy[k] = ty + uy * t
    put.push(k); placedAt[k] = 1
  }

  // 2. The symbols. A file's symbols start together: the file's place in its area comes from its path, and each symbol's from its name,
  // both by hash, so a symbol starts where it started in any snapshot. Each is then held to where it started by a spring, so the
  // relaxation that follows (repulsion, links) moves it a little and never rearranges the area: a commit that adds a few symbols
  // moves the rest by little (#48 stability).
  const px = new Float64Array(n), py = new Float64Array(n), sx0 = new Float64Array(n), sy0 = new Float64Array(n)
  const inFile = new Map<string, number>()
  const fileOf = (i: number) => o.files?.[i] ?? o.names[i]!.split(':')[0]!
  for (let i = 0; i < n; i++) inFile.set(fileOf(i), (inFile.get(fileOf(i)) ?? 0) + 1)
  let prev = '', nth = 0
  for (let i = 0; i < n; i++) {
    const k = o.area[i]!, file = fileOf(i)
    nth = o.names[i] === prev ? nth + 1 : 0
    prev = o.names[i]!
    const [ax, ay] = inDisc(random(fnv(file))), [dx, dy] = inDisc(random(fnv(o.names[i]!) + Math.imul(nth, 0x9e3779b1)))
    const r = FILE * Math.sqrt(inFile.get(file)!)
    let x = cx[k]! + ax * radius[k]! * 0.8 + dx * r, y = cy[k]! + ay * radius[k]! * 0.8 + dy * r
    // Held inside the disc.
    const ox = x - cx[k]!, oy = y - cy[k]!, od = Math.sqrt(ox * ox + oy * oy), edge = radius[k]! * 0.85
    if (od > edge) { x = cx[k]! + (ox / od) * edge; y = cy[k]! + (oy / od) * edge }
    px[i] = x; py[i] = y; sx0[i] = x; sy0[i] = y
  }
  const m = o.links.length / 2, deg = new Int32Array(n)
  for (let j = 0; j < m * 2; j++) deg[o.links[j]!]!++
  // A link inside an area is a spring, weaker the busier its ends, so a hub does not gather everything it touches into one clump.
  // A link across two areas is not a spring but a lean: the symbol is nudged toward the side that faces its neighbour, by the mean
  // direction of its cross links, so it never leaves its cluster for them.
  const ls = new Float64Array(m), across = new Uint8Array(m), outward = new Int32Array(n)
  for (let j = 0; j < m; j++) {
    const a = o.links[j * 2]!, b = o.links[j * 2 + 1]!
    ls[j] = 1 / Math.sqrt(Math.max(deg[a]!, deg[b]!))
    if (o.area[a] !== o.area[b]) { across[j] = 1; outward[a]!++; outward[b]!++ }
  }
  const ticks = ticksFor(n, m), rc = SPACING * 1.15
  const vX = new Float64Array(n), vY = new Float64Array(n), fX = new Float64Array(n), fY = new Float64Array(n), lean = new Float64Array(n * 2), next = new Int32Array(n)
  for (let t = 0; t < ticks; t++) {
    const alpha = (1 - t / ticks) * (1 - t / ticks) * 0.9 + 0.1
    fX.fill(0); fY.fill(0)
    lean.fill(0)
    for (let j = 0; j < m; j++) {
      const a = o.links[j * 2]!, b = o.links[j * 2 + 1]!
      const dx = px[b]! - px[a]!, dy = py[b]! - py[a]!, d = Math.sqrt(dx * dx + dy * dy) + 1e-9
      if (across[j]) { lean[a * 2]! += dx / d; lean[a * 2 + 1]! += dy / d; lean[b * 2]! -= dx / d; lean[b * 2 + 1]! -= dy / d; continue }
      const f = 1.6 * ls[j]! * (Math.min(d, 8) - 0.8) / d
      fX[a]! += dx * f; fY[a]! += dy * f; fX[b]! -= dx * f; fY[b]! -= dy * f
    }
    for (let i = 0; i < n; i++) if (outward[i]) { fX[i]! += (0.08 * lean[i * 2]!) / outward[i]!; fY[i]! += (0.08 * lean[i * 2 + 1]!) / outward[i]! }
    // Short-range repulsion through a grid of cells rc across.
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (let i = 0; i < n; i++) { x0 = Math.min(x0, px[i]!); x1 = Math.max(x1, px[i]!); y0 = Math.min(y0, py[i]!); y1 = Math.max(y1, py[i]!) }
    // Cells at least rc across, so the cells around a symbol hold everything within rc of it.
    const gw = Math.max(1, Math.min(2048, Math.floor((x1 - x0) / rc))), gh = Math.max(1, Math.min(2048, Math.floor((y1 - y0) / rc)))
    const sx = gw / (x1 - x0 + 1e-6), sy = gh / (y1 - y0 + 1e-6)
    const head = new Int32Array(gw * gh).fill(-1)
    for (let i = 0; i < n; i++) { const c = Math.floor((py[i]! - y0) * sy) * gw + Math.floor((px[i]! - x0) * sx); next[i] = head[c]!; head[c] = i }
    for (let i = 0; i < n; i++) {
      const gx = Math.floor((px[i]! - x0) * sx), gy = Math.floor((py[i]! - y0) * sy)
      for (let yy = Math.max(0, gy - 1); yy <= Math.min(gh - 1, gy + 1); yy++) for (let xx = Math.max(0, gx - 1); xx <= Math.min(gw - 1, gx + 1); xx++) {
        for (let j = head[yy * gw + xx]!; j >= 0; j = next[j]!) {
          if (j <= i) continue
          const dx = px[j]! - px[i]!, dy = py[j]! - py[i]!, d2 = dx * dx + dy * dy
          if (d2 >= rc * rc) continue
          // Coincident symbols are split along an axis that depends on their numbers, not on chance.
          const d = Math.sqrt(d2), ux = d < 1e-6 ? ((i + j) % 2 ? 1 : 0) : dx / d, uy = d < 1e-6 ? ((i + j) % 2 ? 0 : 1) : dy / d, f = (1 - d / rc) * 1.3
          fX[i]! -= ux * f; fY[i]! -= uy * f; fX[j]! += ux * f; fY[j]! += uy * f
        }
      }
    }
    for (let i = 0; i < n; i++) {
      const k = o.area[i]!, dx = px[i]! - cx[k]!, dy = py[i]! - cy[k]!, d = Math.sqrt(dx * dx + dy * dy) + 1e-9
      // The cluster force: a weak pull to the centre, and a wall at the disc's edge, so every area is a disc of its own.
      fX[i]! -= (px[i]! - sx0[i]!) * HOLD; fY[i]! -= (py[i]! - sy0[i]!) * HOLD
      if (d > radius[k]! * 0.8) { const f = (d - radius[k]! * 0.8) * 0.5 / d; fX[i]! -= dx * f; fY[i]! -= dy * f }
      vX[i] = (vX[i]! + fX[i]! * alpha) * 0.55; vY[i] = (vY[i]! + fY[i]! * alpha) * 0.55
      const sp = Math.sqrt(vX[i]! * vX[i]! + vY[i]! * vY[i]!)
      if (sp > 1.5) { vX[i]! *= 1.5 / sp; vY[i]! *= 1.5 / sp }
      px[i]! += vX[i]!; py[i]! += vY[i]!
      // The cluster is a disc: a symbol past its edge is put back on it, so no area spills into another.
      const ox = px[i]! - cx[k]!, oy = py[i]! - cy[k]!, od = Math.sqrt(ox * ox + oy * oy), edge = radius[k]! * 0.94
      if (od > edge) { px[i] = cx[k]! + (ox / od) * edge; py[i] = cy[k]! + (oy / od) * edge; vX[i] = 0; vY[i] = 0 }
      const hx = px[i]! - sx0[i]!, hy = py[i]! - sy0[i]!, hd = Math.sqrt(hx * hx + hy * hy)
      if (hd > MOVE) { px[i] = sx0[i]! + (hx / hd) * MOVE; py[i] = sy0[i]! + (hy / hd) * MOVE; vX[i] = 0; vY[i] = 0 }
    }
  }

  // 3. Fitted to the frame by the larger side, centred, with a margin for the labels. The areas lie wider than tall, as a screen does.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (let k = 0; k < A; k++) if (count[k]) { x0 = Math.min(x0, cx[k]! - radius[k]!); x1 = Math.max(x1, cx[k]! + radius[k]!); y0 = Math.min(y0, cy[k]! - radius[k]!); y1 = Math.max(y1, cy[k]! + radius[k]!) }
  const span = Math.max(x1 - x0, y1 - y0) / 0.9, ox = (x0 + x1) / 2 - span / 2, oy = (y0 + y1) / 2 - span / 2
  const q = (v: number) => Math.max(0, Math.min(LAYOUT_SCALE - 1, Math.floor(v * LAYOUT_SCALE)))
  for (let i = 0; i < n; i++) { out[i * 2] = q((px[i]! - ox) / span); out[i * 2 + 1] = q((py[i]! - oy) / span) }
  return out
}

/** Each area's convex hull on the quantised positions, at most `max` vertices, as one record per area: the count, then x and y per vertex; an area with no symbols has a count of 0. */
export function areaHulls(area: ArrayLike<number>, areas: number, positions: Uint16Array, max = 28): Uint16Array {
  const by: number[][] = Array.from({ length: areas }, () => [])
  for (let i = 0; i < area.length; i++) by[area[i]!]!.push(i)
  const out: number[] = []
  for (let k = 0; k < areas; k++) {
    const pts = by[k]!.map((i) => [positions[i * 2]!, positions[i * 2 + 1]!] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const cross = (o: readonly [number, number], a: readonly [number, number], b: readonly [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    const half = (list: ReadonlyArray<readonly [number, number]>) => { const h: Array<readonly [number, number]> = []; for (const p of list) { while (h.length >= 2 && cross(h[h.length - 2]!, h[h.length - 1]!, p) <= 0) h.pop(); h.push(p) } h.pop(); return h }
    const hull = pts.length < 3 ? pts.slice() : [...half(pts), ...half(pts.slice().reverse())]
    const keep = hull.length > max ? Array.from({ length: max }, (_, j) => hull[Math.floor((j * hull.length) / max)]!) : hull
    out.push(keep.length, ...keep.flat())
  }
  return Uint16Array.from(out)
}
