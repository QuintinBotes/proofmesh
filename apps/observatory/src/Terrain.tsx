import type { Graph as Cosmos } from '@cosmos.gl/graph'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ghostAreas, matchIndices, shortName, type GalaxyData } from './galaxyData'
import { OVERLAY_RGB } from './diff'
import { LARGE_AREA, adjacency, areaAt, areaCentre, areaCss, areaRGB, cellRect, coverageOf, drawnStrokes, drawnSymbolLinks, FRAME, GHOST_SIDE, GHOST_Y, GHOSTS, ghostLeft, ghostRect, ghostTop, dotPx, hullScreen, labels as labelsOf, MATCH, matchLook, pairText, RADIUS_PX, sizeOf, symbolSide, symbolsDrawn, STROKE, type Label, type Pair, type Stroke, type Terrain as Model, type View } from './terrainModel'
import { groupsOf, type GroupSet } from './terrainGroups'
import { visible } from './visible'
import { plural } from './plural'
import { UNDRAWN, type Mark } from './time'

type Props = {
  data: GalaxyData; terrain: Model; query: string; focusArea: number | null; hoverArea: number | null; overlay?: Uint8Array | null
  onOpen: (index: number) => void; onHover?: (index: number | null) => void; onHoverArea: (area: number | null) => void; onBundle: (pair: Pair) => void; onClear: () => void
  /** A cell to bring into view, such as a file the palette opened; its key changes each time it is asked for. */
  show?: { cell: number; key: number } | null
  onWebGlFailure: () => void
  /** Time's marks for the step shown (FR1762): drawn over the map at any zoom; a point's own mark is said in its tooltip. */
  marks?: Mark[] | null
  /** What another view draws over the Terrain where it puts it, such as claims at their symbols (#50). */
  drawOver?: (view: View) => ReactNode
}

/** Symbols are drawn once they are this many pixels apart (FR1404); before that the areas stand for them. */
const POINTS_PX = 2
/** An area's symbols are asked for once its box is this many pixels across on both sides (#424): small enough to read its symbols' names soon, as large as the overview needs. */
const AREA_PX = 120
/** The layout's units to cosmos.gl's space (4096 on a side): the frame and the ghost row fit inside it with a margin. */
const MARGIN = 148
const BOTTOM = GHOST_Y + GHOST_SIDE
const SCALE = (4096 - 2 * MARGIN) / BOTTOM
const sx = (x: number) => MARGIN + x * SCALE
const sy = (y: number) => MARGIN + (BOTTOM - y) * SCALE
/** The share of the box left empty on each side when the whole map is fitted. */
const FIT_PAD = 0.05
/** The least a match is drawn across, in pixels. */
const MATCH_PX = 9
/** How long the pointer rests on a symbol before its neighbourhood is lit, so sweeping across points does not repaint each. */
const REST_MS = 45

/** The box to fit, in layout units: the symbols' own box (the root cell's), and the ghost row below it, with room for its labels, when there is one. */
function fitBox(d: GalaxyData, ghosts: number): { x0: number; y0: number; x1: number; y1: number } {
  const r = d.cells.rects, any = d.cells.count.length > 0 && r[2]! > 0
  const box = { x0: any ? r[0]! : 0, y0: any ? r[1]! : 0, x1: any ? r[0]! + r[2]! : FRAME, y1: any ? r[1]! + r[3]! : FRAME }
  if (ghosts) { box.x0 = Math.min(box.x0, ghostLeft(d)); box.x1 = Math.max(box.x1, ghostLeft(d) + ghosts * GHOST_SIDE * 1.25); box.y1 = ghostTop(d) + GHOST_SIDE + FRAME * 0.07 }
  return box
}
/** How many ghost cells are drawn in the row, the one that counts the rest included. */
const ghostCount = (d: GalaxyData) => { const g = ghostAreas(d.areas, GHOSTS); return g.shown.length + (g.rest.areas ? 1 : 0) }

/**
 * Where the map sits before the renderer loads: the box fitted to the view by the renderer's own rule (its fit padding is a share of
 * each side), so nothing moves when it takes over.
 */
function fitView(d: GalaxyData, width: number, height: number): View {
  const b = fitBox(d, ghostCount(d)), w = b.x1 - b.x0, h = b.y1 - b.y0, k = Math.min((width * (1 - 2 * FIT_PAD)) / w, (height * (1 - 2 * FIT_PAD)) / h)
  return { kx: k, bx: width / 2 - (k * (b.x0 + b.x1)) / 2, ky: k, by: height / 2 - (k * (b.y0 + b.y1)) / 2, width, height }
}

/** The corners the renderer fits, in its space. */
const fitCorners = (d: GalaxyData) => { const b = fitBox(d, ghostCount(d)); return new Float32Array([sx(b.x0), sy(b.y0), sx(b.x1), sy(b.y1)]) }

/** The weight of a link between symbols, 0 to 1: the layout's own, so a link between two busy symbols counts for less than one between two quiet ones. */
const linkWeight = (da: number, db: number) => 1 / Math.sqrt(Math.max(1, da, db))
/** A link's opacity at rest, by its weight. */
const linkAlpha = (w: number) => 0.05 + 0.3 * w

const EMPTY_GROUPS: GroupSet = { groups: [], frames: [], bundles: [], areas: new Set() }

/** A smooth closed curve through the middles of a polygon's sides, its corners as control points. */
function smooth(g: CanvasRenderingContext2D, p: number[]) {
  const n = p.length / 2
  g.beginPath()
  g.moveTo((p[0]! + p[(n - 1) * 2]!) / 2, (p[1]! + p[(n - 1) * 2 + 1]!) / 2)
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; g.quadraticCurveTo(p[i * 2]!, p[i * 2 + 1]!, (p[i * 2]! + p[j * 2]!) / 2, (p[i * 2 + 1]! + p[j * 2 + 1]!) / 2) }
  g.closePath()
}

/** An area's hull on screen pushed outward by pad pixels, so it holds its symbols with room to spare; an area with no hull is a disc. */
function padded(d: GalaxyData, t: Model, v: View, k: number, pad: number): { points: number[]; cx: number; cy: number; radius: number } {
  const h = hullScreen(d, v, k), n = h.length / 2
  const [lx, ly] = areaCentre(d, t, k), cx = lx * v.kx + v.bx, cy = ly * v.ky + v.by
  if (n < 3) { const r = RADIUS_PX + pad / 2; return { points: Array.from({ length: 12 }, (_, i) => [cx + r * Math.cos((i * Math.PI) / 6), cy + r * Math.sin((i * Math.PI) / 6)]).flat(), cx, cy, radius: r } }
  const points: number[] = []
  let radius = 0
  for (let i = 0; i < n; i++) {
    const dx = h[i * 2]! - cx, dy = h[i * 2 + 1]! - cy, len = Math.hypot(dx, dy) || 1
    points.push(h[i * 2]! + (dx / len) * pad, h[i * 2 + 1]! + (dy / len) * pad); radius = Math.max(radius, len + pad)
  }
  return { points, cx, cy, radius }
}

/**
 * The map under the points: each area as a soft halo tinted in its colour and held by a hull, and, before the renderer has loaded, the
 * symbols and bundles too, which the renderer draws once it is there. The hull of the area the pointer rests on is brighter.
 */
function drawBackdrop(cv: HTMLCanvasElement, v: View, d: GalaxyData, t: Model, o: { hover: number | null; lite: boolean; strokes: Stroke[]; overlay?: Uint8Array | null; cells: number[]; top: number; groups: GroupSet }) {
  // Half resolution: the halos are soft, and a full-size canvas held about 10 MB more than the 150 MB budget allows (#575).
  const ratio = (window.devicePixelRatio || 1) * 0.5
  const g = cv.getContext('2d')
  if (!g) return
  // Resizing a canvas reallocates its backing store, and this runs on every render: resize only when the box has, else clear.
  const w = Math.round(v.width * ratio), h = Math.round(v.height * ratio)
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h } else { g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, w, h) }
  g.setTransform(ratio, 0, 0, ratio, 0, 0)
  const onScreen = (q: { left: number; top: number; width: number; height: number }) => q.left < v.width && q.top < v.height && q.left + q.width > 0 && q.top + q.height > 0
  const side = symbolSide(d, v)
  // The halo grows with the symbols' spacing, but never fills the gap between areas.
  const pad = Math.max(6, Math.min(34, side * 2.2))
  d.areas.forEach((a, k) => {
    const c = t.areaCell[k]!
    if (c < 0 || !a.count) return
    const q = cellRect(d, v, c)
    if (!onScreen({ left: q.left - 60, top: q.top - 60, width: q.width + 120, height: q.height + 120 })) return
    const hot = o.hover === k, { points, cx, cy, radius } = padded(d, t, v, k, pad)
    smooth(g, points)
    // Soft: brightest where the symbols are densest, which is the middle, fading toward the edge, then a thin edge and a glow.
    const fill = g.createRadialGradient(cx, cy, 0, cx, cy, Math.max(radius, 1))
    fill.addColorStop(0, areaCss(k, hot ? 0.26 : 0.17)); fill.addColorStop(0.7, areaCss(k, hot ? 0.16 : 0.09)); fill.addColorStop(1, areaCss(k, hot ? 0.12 : 0.06))
    g.fillStyle = fill; g.fill()
    // The glow is a wider, fainter stroke under the edge, not a shadow blur: blur surfaces held tens of MB of GPU memory (#575).
    g.strokeStyle = areaCss(k, hot ? 0.3 : 0.14); g.lineWidth = hot ? 9 : 5; g.stroke()
    g.strokeStyle = areaCss(k, hot ? 0.95 : 0.42); g.lineWidth = hot ? 2 : 1.25; g.stroke()
  })
  // A large area not yet zoomed into is drawn as its folders and files, packed without overlap, then the bundles between them (#527).
  const peak = Math.max(1, ...o.groups.groups.map((c) => c.count))
  g.lineWidth = 1
  for (const f of o.groups.frames) { g.strokeStyle = areaCss(f.area, 0.3); g.strokeRect(f.rect.left + 0.5, f.rect.top + 0.5, Math.max(0, f.rect.width - 1), Math.max(0, f.rect.height - 1)) }
  for (const c of o.groups.groups) {
    const q = c.rect, w = Math.max(0.5, q.width - 2), h = Math.max(0.5, q.height - 2)
    g.fillStyle = areaCss(c.area, 0.16 + 0.34 * (Math.log(1 + c.count) / Math.log(1 + peak)))
    g.fillRect(q.left + 1, q.top + 1, w, h)
    if (w >= 4 && h >= 4) { g.strokeStyle = areaCss(c.area, 0.55); g.strokeRect(q.left + 1.5, q.top + 1.5, w - 1, h - 1) }
  }
  const top = Math.max(1, ...o.groups.bundles.map((b) => b.count))
  for (const b of o.groups.bundles) {
    const p = o.groups.groups[b.from]!.rect, q = o.groups.groups[b.to]!.rect
    const x0 = p.left + p.width / 2, y0 = p.top + p.height / 2, x1 = q.left + q.width / 2, y1 = q.top + q.height / 2, dx = x1 - x0, dy = y1 - y0, bend = 0.12
    g.beginPath(); g.moveTo(x0, y0); g.quadraticCurveTo((x0 + x1) / 2 - dy * bend, (y0 + y1) / 2 + dx * bend, x1, y1)
    g.strokeStyle = `rgba(127,212,255,${0.2 + 0.5 * (b.count / top)})`; g.lineWidth = 0.75 + 1.5 * (b.count / top); g.stroke()
    g.fillStyle = 'rgba(127,212,255,0.9)'
    for (const [x, y] of [[x0, y0], [x1, y1]]) { g.beginPath(); g.arc(x!, y!, 2.5, 0, Math.PI * 2); g.fill() }
  }
  // The cells the palette opened, outlined where they lie.
  for (const c of o.cells) {
    const q = cellRect(d, v, c)
    if (!onScreen(q)) continue
    g.setLineDash([5, 4]); g.strokeStyle = 'rgba(255,255,255,0.75)'; g.lineWidth = 1.25; g.strokeRect(q.left, q.top, q.width, q.height); g.setLineDash([])
  }
  if (!o.lite) return
  // Symbols once they are POINTS_PX apart, and the links between them, then the bundles over them: the renderer's look, flat.
  if (side >= POINTS_PX) {
    const drawn = d.areas.map((_, k) => t.areaCell[k]! < 0 || symbolsDrawn(d, t, v, k))
    const strokesBy = new Map<number, Path2D>()
    for (const j of drawnSymbolLinks(d.links, (i) => !!d.names[i])) {
      const a = d.links[j]!, b = d.links[j + 1]!
      if (!drawn[d.area[a]!]) continue
      let path = strokesBy.get(d.area[a]!)
      if (!path) strokesBy.set(d.area[a]!, (path = new Path2D()))
      path.moveTo(d.positions[a * 2]! * v.kx + v.bx, d.positions[a * 2 + 1]! * v.ky + v.by); path.lineTo(d.positions[b * 2]! * v.kx + v.bx, d.positions[b * 2 + 1]! * v.ky + v.by)
    }
    g.lineWidth = 0.7
    for (const [k, path] of strokesBy) { g.strokeStyle = areaCss(k, 0.14); g.stroke(path) }
    let from = 0
    d.areas.forEach((a, k) => {
      const to = from + a.count
      if (a.count && drawn[k] && (!d.more || d.more.has(k))) {
        for (let i = from; i < to; i++) {
          const mark = o.overlay?.[i]
          g.fillStyle = mark ? `rgb(${OVERLAY_RGB[mark]!.map((x) => Math.round(x * 255)).join()})` : areaCss(k, 0.95)
          g.beginPath(); g.arc(d.positions[i * 2]! * v.kx + v.bx, d.positions[i * 2 + 1]! * v.ky + v.by, Math.max(0.9, (sizeOf(d.degree[i]!, o.top) * dotPx(side)) / 2), 0, 2 * Math.PI); g.fill()
        }
      }
      from = to
    })
  }
  const anchor = (k: number) => { const [x, y] = areaCentre(d, t, k); return [x * v.kx + v.bx, y * v.ky + v.by] as const }
  const max = Math.max(1, ...t.pairs.map((p) => p.observed + p.inferred))
  for (const { pair, basis, count } of o.strokes) {
    if (t.areaCell[pair.from]! < 0 || t.areaCell[pair.to]! < 0) continue
    const [x0, y0] = anchor(pair.from), [x1, y1] = anchor(pair.to), weight = Math.log(1 + count) / Math.log(1 + max)
    const mx = (x0 + x1) / 2 - (y1 - y0) * 0.18, my = (y0 + y1) / 2 + (x1 - x0) * 0.18
    g.strokeStyle = areaCss(pair.from, bundleAlpha(weight) * bundleFade(side)); g.fillStyle = g.strokeStyle
    g.lineWidth = linkWidth(weight)
    g.setLineDash(basis === 'inferred' ? [7, 5] : [])
    g.beginPath(); g.moveTo(x0, y0); g.quadraticCurveTo(mx, my, x1, y1); g.stroke()
    const a = Math.atan2(y1 - my, x1 - mx), L = 6 + g.lineWidth * 2
    g.setLineDash([]); g.beginPath(); g.moveTo(x1, y1)
    g.lineTo(x1 - L * Math.cos(a - 0.4), y1 - L * Math.sin(a - 0.4)); g.lineTo(x1 - L * Math.cos(a + 0.4), y1 - L * Math.sin(a + 0.4)); g.fill()
  }
}
/** A bundle's width in pixels, 1.2 to 4, by its share of the strongest. */
const linkWidth = (weight: number) => 1.2 + 2.8 * weight
/** A bundle's opacity, by its share of the strongest: the strongest read first, the rest recede (FR1402). */
const bundleAlpha = (weight: number) => 0.25 + 0.65 * weight
/** Bundles recede as the symbols spread out, so up close they do not draw over the code being read. */
const bundleFade = (side: number) => Math.max(0.15, Math.min(1, 1 - (side - 8) / 40))

export function Terrain({ data: d, terrain: t, query, focusArea, hoverArea, overlay, onOpen, onHover, onHoverArea, onBundle, onClear, show, onWebGlFailure, marks, drawOver }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const cosmos = useRef<Cosmos | null>(null)
  const handlers = useRef({ onOpen, onHover, onHoverArea, onBundle, onWebGlFailure })
  handlers.current = { onOpen, onHover, onHoverArea, onBundle, onWebGlFailure }
  // The model grows as areas arrive (#424); the renderer is built once per galaxy and reads the current one.
  const model = useRef(t)
  model.current = t
  const pointOverlay = useRef(overlay)
  const mouse = useRef({ x: 0, y: 0 })
  const notes = useRef(new Map<number, string>())
  notes.current = new Map((marks ?? []).flatMap((m) => (m.index === null ? [] : [[m.index, m.title] as const])))
  const [ready, setReady] = useState(false)
  // The renderer loads on the first gesture that needs a camera (#423); until then the area level is drawn on a canvas of its own.
  const [engaged, setEngaged] = useState(false)
  const [fitted, setFitted] = useState(false)
  const backdrop = useRef<HTMLCanvasElement>(null)
  const afterReady = useRef<((g: Cosmos) => void) | null>(null)
  const [view, setView] = useState<View | null>(null)
  const [tip, setTip] = useState<{ x: number; y: number; title: string; lines: string[]; index?: number; area?: number } | null>(null)
  // A finger has no hover (#565): a long press names what is under it in a card, and only that press does; the mouse events that follow a tap are ignored.
  const touching = useRef(false), card = useRef(false), press = useRef<{ timer: number; x: number; y: number } | null>(null), pressed = useRef(false)
  const [cardUp, setCardUp] = useState(false)
  const [shown, setShown] = useState<{ matched: number } | null>(null)
  // The symbol picked, and the one the pointer rests on, light their neighbourhoods; the label's pinned list follows them.
  const [lit, setLit] = useState<number[]>([])
  // A search with few matches names them, at any zoom.
  const [named, setNamed] = useState<number[]>([])
  const sync = useRef<{ search: (picked: number[] | null) => void; grow: (m: Model) => void; links: (s: Stroke[], pairs: Pair[]) => void; paint: () => void; light: () => void } | null>(null)
  const symbolHover = useRef(-1), selected = useRef(-1), linkHover = useRef(-1), strokesNow = useRef<Stroke[]>([]), linkStrokes = useRef<Stroke[]>([])
  const hoverNow = useRef<() => void>(() => {})

  // The drawn bundles follow the area the pointer rests on (FR1402).
  const strokes = drawnStrokes(t.pairs, hoverArea)
  strokesNow.current = strokes
  const strokeKey = strokes.map((x) => `${x.basis}${x.pair.from}>${x.pair.to}`).join()
  // The drawn symbols, busiest first, which the labels name in that order: made when symbols are first far enough apart to be named, and again as areas arrive.
  const hubsHeld = useRef<{ t: Model; list: Uint32Array } | null>(null)
  const hubs = () => {
    if (hubsHeld.current?.t !== t) {
      const out: number[] = []
      for (let i = 0; i < d.n; i++) if (d.names[i]) out.push(i)
      out.sort((a, b) => d.degree[b]! - d.degree[a]! || a - b)
      hubsHeld.current = { t, list: Uint32Array.from(out) }
    }
    return hubsHeld.current.list
  }
  // The largest degree of a symbol drawn, which sizes the hubs against the rest.
  const topDegree = useMemo(() => { let top = 0; for (let i = 0; i < d.n; i++) if (d.degree[i]! > top) top = d.degree[i]!; return top }, [d, t])
  const topRef = useRef(topDegree)
  topRef.current = topDegree

  useEffect(() => {
    const host = box.current
    if (!host || !engaged) return
    let stop = () => {}, cancelled = false
    const build = (Graph: typeof import('@cosmos.gl/graph').Graph): (() => void) => {
      const A = d.areas.length, N = d.n
      const pos = new Float32Array((N + A) * 2), colors = new Float32Array((N + A) * 4), sizes = new Float32Array(N + A)
      const shownAt = new Uint8Array(N)
      const loaded = new Set<number>(), placed = new Set<number>(), asking = new Set<number>()
      let detailNow = '', matches: Set<number> | null = null, g: Cosmos | undefined, dead = false, frame = 0, zoomK = 0, rest = 0, sideNow = 1, fade = 1
      try {
        g = new Graph(host, {
          backgroundColor: [0, 0, 0, 0], enableSimulation: false, enableDrag: false, fitViewOnInit: false, rescalePositions: false, transitionDuration: 0,
          scalePointsOnZoom: false, pointOpacity: 1, pointDefaultStrokeWidth: 0, renderHoveredPointRing: true, hoveredPointRingColor: '#ffffff', focusedPointRingColor: MATCH,
          curvedLinks: true, curvedLinkWeight: 0.8, curvedLinkControlPointDistance: 0.2, linkBlending: true, linkOpacity: 1, linkVisibilityDistanceRange: [0, 1], linkVisibilityMinTransparency: 1,
          linkDashLength: 7, linkDashGap: 5, linkArrowsSizeScale: 1.5, hoveredLinkWidthIncrease: 2, hoveredPointCursor: 'pointer', hoveredLinkCursor: 'pointer', showFPSMonitor: false, attribution: '',
          onZoom: () => update(),
          onPointMouseOver: (i) => { if (i < N && shownAt[i]) { symbolHover.current = i; handlers.current.onHover?.(i); hoverNow.current(); restSoon() } },
          onPointMouseOut: () => { if (symbolHover.current >= 0) { symbolHover.current = -1; handlers.current.onHover?.(null); hoverNow.current(); restSoon() } },
          onLinkMouseOver: (i) => { linkHover.current = i < bundleCount ? i : -1; hoverNow.current() },
          onLinkMouseOut: () => { linkHover.current = -1; hoverNow.current() },
          onLinkClick: (i) => { const s = linkStrokes.current[i]; if (i < bundleCount && s) handlers.current.onBundle(s.pair) },
          onClick: (i) => {
            if (i !== undefined && i < N && shownAt[i]) { selected.current = i; picked(i); light(); return handlers.current.onOpen(i) }
            if (linkHover.current >= 0) return
            const v = viewOf(), k = areaAt(d, model.current, v, mouse.current.x, mouse.current.y)
            if (k >= 0 && model.current.areaCell[k]! >= 0) return zoomToCell(g!, d, model.current.areaCell[k]!, 400)
            // A click on empty ground drops the pick.
            if (selected.current >= 0) { selected.current = -1; picked(undefined); light() }
          },
        })
      } catch {
        handlers.current.onWebGlFailure()
        return () => {}
      }
      cosmos.current = g
      const graph = g
      let bundleCount = 0
      const viewOf = (): View => {
        const o = graph.spaceToScreenPosition([sx(0), sy(0)]), e = graph.spaceToScreenPosition([sx(FRAME), sy(FRAME)])
        return { kx: (e[0] - o[0]) / FRAME, bx: o[0], ky: (e[1] - o[1]) / FRAME, by: o[1], width: host.offsetWidth, height: host.offsetHeight }
      }
      const picked = (i: number | undefined) => graph.setConfigPartial({ focusedPointIndex: i })
      /** Each area's anchor, at the centre of its hull, which its bundles join. */
      const anchors = () => {
        const m = model.current
        for (let k = 0; k < A; k++) {
          if (m.areaCell[k]! < 0) continue
          const [x, y] = areaCentre(d, m, k)
          pos[(N + k) * 2] = sx(x); pos[(N + k) * 2 + 1] = sy(y)
        }
      }
      /** Puts the points of every area held into the position buffer, once each. */
      const place = () => {
        let from = 0, any = false
        d.areas.forEach((a, k) => {
          const to = from + a.count
          if (a.count && !placed.has(k) && (!d.more || d.more.has(k))) {
            for (let i = from; i < to; i++) { pos[i * 2] = sx(d.positions[i * 2]!); pos[i * 2 + 1] = sy(d.positions[i * 2 + 1]!) }
            placed.add(k); any = true
          }
          from = to
        })
        return any
      }
      const put = (i: number, rgb: readonly [number, number, number], alpha: number, size: number) => { colors.set([rgb[0], rgb[1], rgb[2], alpha], i * 4); sizes[i] = size }
      /** The symbols lit: the one picked or under the pointer and every symbol linked to it. */
      let nearby: Set<number> | null = null
      const lightSet = () => {
        const f = symbolHover.current >= 0 ? symbolHover.current : selected.current
        if (f < 0) return null
        const a = adjacency(d), set = new Set<number>([f])
        for (let j = a.starts[f]!; j < a.starts[f + 1]!; j++) set.add(a.list[j]!)
        return set
      }
      /** Colours and sizes: the symbols of the areas the zoom has reached, the lit neighbourhood bright over the rest, the matches over them at any zoom, the changed ones in their change's colour. */
      const paint = () => {
        const searching = !!matches, top = topRef.current, spacing = dotPx(sideNow)
        nearby = lightSet()
        const moved = place()
        const vNow = viewOf()
        let from = 0
        d.areas.forEach((a, area) => {
          // A large area is clusters until its symbols are far enough apart (#527); the matches below still show.
          const to = from + a.count, on = a.count > 0 && loaded.has(area) && (!d.more || d.more.has(area)) && symbolsDrawn(d, model.current, vNow, area), rgb = areaRGB(area)
          for (let i = from; i < to; i++) {
            // A point whose area has not arrived has no name yet, and is not drawn.
            const mark = pointOverlay.current?.[i]
            shownAt[i] = on && d.names[i] ? 1 : 0
            const size = sizeOf(d.degree[i]!, top) * spacing, on1 = !nearby || nearby.has(i)
            if (!shownAt[i]) put(i, rgb, 0, 0)
            else if (mark) put(i, OVERLAY_RGB[mark]!, on1 ? 1 : 0.35, size * 1.4)
            else put(i, rgb, on1 ? (searching ? 0.2 : 0.95) : 0.14, on1 && nearby ? size * 1.3 : size)
          }
          from = to
        })
        if (matches) { const look = matchLook(matches.size, MATCH_PX); for (const i of matches) { shownAt[i] = 1; put(i, [1, 0.83, 0.43], look.alpha, Math.min(look.maxPx, Math.max(sizeOf(d.degree[i]!, top) * spacing * look.scale, look.minPx))) } }
        if (moved) graph.setPointPositions(pos, true)
        graph.setPointColors(colors); graph.setPointSizes(sizes)
        flush()
      }
      /** Bundles occupy the first renderer link indices, followed by the sampled symbol links. */
      let bundleSet: { pairs: Float32Array; colors: Float32Array; widths: Float32Array; styles: Float32Array } = { pairs: new Float32Array(0), colors: new Float32Array(0), widths: new Float32Array(0), styles: new Float32Array(0) }
      const wire = (s: Stroke[], pairs: Pair[]) => {
        const m = model.current
        const live = s.filter((x) => m.areaCell[x.pair.from]! >= 0 && m.areaCell[x.pair.to]! >= 0)
        const max = Math.max(1, ...pairs.map((p) => p.observed + p.inferred))
        const links = new Float32Array(live.length * 2), lc = new Float32Array(live.length * 4), lw = new Float32Array(live.length), ls = new Float32Array(live.length)
        live.forEach(({ pair, basis, count }, k) => {
          const weight = Math.log(1 + count) / Math.log(1 + max), rgb = areaRGB(pair.from)
          links.set([N + pair.from, N + pair.to], k * 2); lc.set([rgb[0], rgb[1], rgb[2], bundleAlpha(weight) * fade], k * 4); lw[k] = linkWidth(weight); ls[k] = basis === 'inferred' ? 1 : 0
        })
        // The link indices the renderer reports are the drawn strokes' (unplaceable ones are dropped from both).
        linkStrokes.current = live
        bundleCount = live.length
        bundleSet = { pairs: links, colors: lc, widths: lw, styles: ls }
        flush()
      }
      /** Hands the renderer the bundles and the symbol links: a link joins two drawn symbols, its opacity by its weight, brighter when it touches the lit symbol. */
      const flush = () => {
        const f = symbolHover.current >= 0 ? symbolHover.current : selected.current
        const symbolLinks = drawnSymbolLinks(d.links, (i) => !!shownAt[i], f)
        const live = symbolLinks.length
        const links = new Float32Array((bundleCount + live) * 2), lc = new Float32Array((bundleCount + live) * 4), lw = new Float32Array(bundleCount + live), ls = new Float32Array(bundleCount + live)
        links.set(bundleSet.pairs); lc.set(bundleSet.colors); lw.set(bundleSet.widths); ls.set(bundleSet.styles)
        let at = bundleCount
        for (const j of symbolLinks) {
          const a = d.links[j]!, b = d.links[j + 1]!
          // A link across two areas is fainter and finer than one inside an area: it says where a symbol leans, not what it is part of.
          const rgb = areaRGB(d.area[a]!), touch = f >= 0 && (a === f || b === f), w = linkWeight(d.degree[a]!, d.degree[b]!), within = d.area[a] === d.area[b] ? 1 : 0.3
          links[at * 2] = a; links[at * 2 + 1] = b
          lc.set([rgb[0], rgb[1], rgb[2], touch ? 0.95 : (matches ? 0.5 : 1) * (f >= 0 ? 0.35 : 1) * linkAlpha(w) * within], at * 4)
          lw[at] = touch ? 1.8 : (0.7 + 0.5 * w) * (within === 1 ? 1 : 0.7)
          at++
        }
        const arrows = new Array<boolean>(bundleCount + live).fill(false).fill(true, 0, bundleCount)
        graph.setLinks(links); graph.setLinkColors(lc); graph.setLinkWidths(lw); graph.setLinkStyles(ls); graph.setLinkArrows(arrows)
        graph.render(0, 0)
      }
      const light = () => { setLit(lightList()); paint() }
      /** The symbols whose names are said first: the lit symbol and its busiest neighbours. */
      const lightList = () => {
        const f = symbolHover.current >= 0 ? symbolHover.current : selected.current
        if (f < 0) return []
        const a = adjacency(d), near = [...a.list.subarray(a.starts[f], a.starts[f + 1])].filter((i) => d.names[i])
        near.sort((x, y) => d.degree[y]! - d.degree[x]! || x - y)
        return [f, ...near.slice(0, 14)]
      }
      const restSoon = () => { clearTimeout(rest); rest = window.setTimeout(light, REST_MS) }
      const update = () => {
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => {
          if (dead) return
          const v = viewOf()
          setView(v)
          const k = graph.getZoomLevel(), before = loaded.size, drawPoints = symbolSide(d, v) >= POINTS_PX
          d.areas.forEach((area, a) => {
            const c = model.current.areaCell[a]!
            if (!area.count || c < 0 || loaded.has(a)) return
            const q = cellRect(d, v, c)
            if (q.left > v.width || q.top > v.height || q.left + q.width < 0 || q.top + q.height < 0) return
            // The areas on screen are asked for as the zoom reaches them (#424): a box big enough to read, or points big enough to draw.
            if (!drawPoints && !(q.width >= AREA_PX && q.height >= AREA_PX)) return
            if (d.more && !d.more.has(a)) {
              if (!asking.has(a)) { asking.add(a); d.more.ensure([a]).then(() => { if (!dead) update() }, () => { /* the area stays unread; search and the tables say what they can */ }) }
              return
            }
            loaded.add(a)
          })
          // A match keeps a few pixels' width as the zoom changes.
          const resize = !!matches?.size && Math.abs(k - zoomK) > zoomK * 0.04
          zoomK = k
          // Points keep their size on screen as the zoom changes, and are resized once it has moved on enough; bundles fade with the spacing.
          const side = symbolSide(d, v), grown = Math.abs(dotPx(side) - dotPx(sideNow)) > dotPx(sideNow) * 0.12, faded = Math.abs(bundleFade(side) - fade) > 0.04
          sideNow = side
          if (faded) { fade = bundleFade(side); wire(strokesNow.current, model.current.pairs) }
          // A large area changes between clusters and symbols as the zoom reaches its threshold (#527).
          const detail = d.areas.map((a, k) => (a.count > LARGE_AREA && symbolsDrawn(d, model.current, v, k) ? 1 : 0)).join('')
          const detailed = detail !== detailNow
          detailNow = detail
          if (loaded.size > before || resize || grown || detailed) paint()
        })
      }
      sync.current = {
        search: (list) => { matches = list && new Set(list); paint() }, paint, light,
        grow: (m) => { anchors(); graph.setPointPositions(pos, true); wire(strokesNow.current, m.pairs) }, links: wire,
      }
      const resize = new ResizeObserver(update)
      resize.observe(host)
      void graph.ready.then(() => {
        if (dead) return
        anchors()
        place()
        graph.setPointPositions(pos, true)
        paint()
        wire(strokesNow.current, model.current.pairs)
        graph.setZoomTransformByPointPositions(fitCorners(d), 0, undefined, FIT_PAD, false)
        // The fit is a transition of no length, which lands a frame or two later: ready once the map is where the first view put it.
        const want = fitView(d, host.offsetWidth, host.offsetHeight)
        let tries = 0
        const settle = () => {
          if (dead) return
          const v = viewOf()
          if ((Math.abs(v.kx - want.kx) < want.kx * 0.002 && Math.abs(v.bx - want.bx) < 1) || ++tries > 60) {
            zoomK = graph.getZoomLevel()
            host.dataset.drawn = 'true'
            setReady(true); update()
            const go = afterReady.current; afterReady.current = null; go?.(graph)
          } else requestAnimationFrame(settle)
        }
        settle()
      }, () => handlers.current.onWebGlFailure())
      return () => { dead = true; clearTimeout(rest); cancelAnimationFrame(frame); resize.disconnect(); try { graph.destroy() } catch { /* the context is already gone */ } delete host.dataset.drawn; cosmos.current = null; sync.current = null; symbolHover.current = -1; selected.current = -1; linkHover.current = -1; setLit([]); setReady(false) }
    }
    void import('./cosmos').then(({ Graph }) => { if (!cancelled) stop = build(Graph) })
    return () => { cancelled = true; stop() }
  }, [d, engaged])
  // The cells of the areas that have arrived join the drawing.
  useEffect(() => { sync.current?.grow(t) }, [t])
  // The bundles drawn follow the pointer's area.
  useEffect(() => { if (ready) sync.current?.links(strokes, t.pairs) }, [strokeKey, ready])

  // Before the renderer: the area level fitted to the box and drawn on a 2D canvas, redrawn as areas arrive, the box resizes or the hovered area changes (#423).
  useEffect(() => {
    const el = box.current
    if (!el || engaged) return
    const draw = () => {
      const width = el.offsetWidth, height = el.offsetHeight
      if (!width || !height) return
      const v = fitView(d, width, height)
      setView(v)
      // The areas big enough on screen to read are asked for, as the renderer does once it is there (#424).
      d.areas.forEach((a, k) => {
        const c = model.current.areaCell[k]!
        if (!a.count || c < 0 || !d.more || d.more.has(k)) return
        const q = cellRect(d, v, c)
        if ((q.width >= AREA_PX && q.height >= AREA_PX) || symbolSide(d, v) >= POINTS_PX) d.more.ensure([k]).catch(() => {})
      })
      el.dataset.drawn = 'true'
      setFitted(true)
    }
    draw()
    const watch = new ResizeObserver(draw)
    watch.observe(el)
    return () => { watch.disconnect(); delete el.dataset.drawn }
  }, [d, t, engaged])
  const pinnedCell = show ? show.cell : -1
  const groups = useMemo(() => (view ? groupsOf(d, t, view) : EMPTY_GROUPS), [d, t, view])
  const placed: Label[] = useMemo(() => (view ? labelsOf(d, t, view, { groups, hubs, pinned: [...lit, ...named], chip: !!shown, cells: pinnedCell >= 0 ? [pinnedCell] : [] }) : []), [d, t, view, groups, lit, named, shown, pinnedCell])
  useEffect(() => {
    const cv = backdrop.current
    if (cv && view) drawBackdrop(cv, view, d, model.current, { hover: hoverArea, lite: !(engaged && ready), strokes: strokesNow.current, overlay, cells: pinnedCell >= 0 ? [pinnedCell] : [], top: topDegree, groups })
  })

  // The pointer rests on a symbol, else a bundle, else the area it is over: its bundles are drawn, and a tip names it.
  hoverNow.current = () => {
    const { x, y } = mouse.current, m = model.current
    const i = symbolHover.current
    if (touching.current && !card.current) return
    if (i >= 0) {
      handlers.current.onHoverArea(d.area[i]!)
      return setTip({ x, y, index: i, title: shortName(d.names[i]!), lines: [d.names[i]!, d.areas[d.area[i]!]!.name, ...(notes.current.has(i) ? [notes.current.get(i)!] : [])] })
    }
    const s = linkHover.current >= 0 ? linkStrokes.current[linkHover.current] : undefined
    if (s) return setTip({ x, y, title: s.basis === 'inferred' ? 'Inferred bundle, dashed' : 'Observed bundle, solid', lines: [pairText(d, s.pair), 'Click to list its relationships'] })
    const v = view
    if (!v) return
    const k = areaAt(d, m, v, x, y)
    if (k < 0) { handlers.current.onHoverArea(null); return setTip(null) }
    const a = d.areas[k]!, cov = coverageOf(a)
    handlers.current.onHoverArea(k)
    setTip({ x, y, area: k, title: a.name, lines: [plural(a.count, 'symbol'), ...(cov.text ? [cov.text] : [])] })
  }

  // A search, a zoom to an area or a file needs the camera and the points, so the renderer loads for it.
  useEffect(() => { if (!engaged && (focusArea !== null || show || query.trim().length >= 2)) setEngaged(true) }, [engaged, focusArea, show, query])
  /** Loads the renderer, then runs what the gesture meant. */
  const engage = (then?: (g: Cosmos) => void) => { if (then) afterReady.current = then; setEngaged(true) }

  // Search draws its matches at any zoom, over the points the zoom has shown; clearing it leaves only those.
  useEffect(() => {
    if (!ready) return
    pointOverlay.current = overlay
    const picked = query.trim().length >= 2 ? matchIndices(d, query) : null
    // The count is said at once; redrawing the matches waits until that frame has painted, and a further keystroke cancels it (NFR005).
    setShown(picked && { matched: picked.length })
    setNamed(picked && picked.length <= 24 ? picked : [])
    let later = 0
    const soon = requestAnimationFrame(() => { later = window.setTimeout(() => sync.current?.search(picked), 0) })
    return () => { cancelAnimationFrame(soon); clearTimeout(later) }
  }, [query, overlay, d, ready])

  useEffect(() => { const g = cosmos.current; if (g && ready && focusArea !== null && t.areaCell[focusArea]! >= 0) zoomToCell(g, d, t.areaCell[focusArea]!) }, [focusArea, ready, d])
  useEffect(() => { const g = cosmos.current; if (g && ready && show) zoomToCell(g, d, show.cell) }, [show?.key, ready])

  const zoomBy = (f: number) => { const g = cosmos.current; if (g && ready) g.setZoomLevel(g.getZoomLevel() * f, 250, false); else engage((c) => c.setZoomLevel(c.getZoomLevel() * f, 0, false)) }
  const fit = (duration: number) => (g: Cosmos) => g.setZoomTransformByPointPositions(fitCorners(d), duration, undefined, FIT_PAD, false)
  const dismissCard = () => { card.current = false; setCardUp(false); symbolHover.current = -1; linkHover.current = -1; handlers.current.onHover?.(null); handlers.current.onHoverArea(null); setTip(null) }
  const filterLabel = focusArea !== null ? `Area ${d.areas[focusArea]!.name}` : `“${query.trim()}”`
  const ghosts = ghostAreas(d.areas, GHOSTS)
  // The tip keeps inside the Terrain: beside the pointer, on whichever side has room.
  const tipAt = (p: { x: number; y: number }): CSSProperties => ({ ...(view && p.x > view.width * 0.55 ? { right: view.width - p.x + 14 } : { left: p.x + 14 }), ...(view && p.y > view.height * 0.7 ? { bottom: view.height - p.y + 14 } : { top: p.y + 14 }) })
  return (
    <div className="terrain" data-ready={fitted || ready || undefined} data-snapshot={d.snapshotId} onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); mouse.current = { x: e.clientX - r.left, y: e.clientY - r.top }; hoverNow.current() }}
      onPointerDown={(e) => {
        if (!engaged) engage()
        touching.current = e.pointerType === 'touch'
        if (!touching.current) return
        const first = !press.current && !(e.target as HTMLElement).closest('.canvas-controls, .galaxy-tip, button')
        if (card.current && !(e.target as HTMLElement).closest('.galaxy-tip')) dismissCard()
        if (press.current) { window.clearTimeout(press.current.timer); press.current = null; return }
        if (!first) return
        const at = { x: e.clientX, y: e.clientY }
        press.current = { ...at, timer: window.setTimeout(() => {
          const r = box.current?.getBoundingClientRect()
          if (!r) return
          pressed.current = true
          card.current = true
          mouse.current = { x: at.x - r.left, y: at.y - r.top }
          // The renderer finds the point under the pointer from a mouse move; this is the one the finger stands for.
          box.current?.querySelector('canvas')?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: at.x, clientY: at.y }))
          setCardUp(true)
          hoverNow.current()
        }, 500) }
      }}
      onPointerMove={(e) => { const p = press.current; if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) { window.clearTimeout(p.timer); press.current = null } }}
      onPointerUp={() => { if (press.current) { window.clearTimeout(press.current.timer); press.current = null } }}
      onPointerCancel={() => { if (press.current) { window.clearTimeout(press.current.timer); press.current = null } }}
      onClickCapture={(e) => { if (pressed.current) { pressed.current = false; e.stopPropagation(); e.preventDefault() } }}
      onContextMenu={(e) => { if (touching.current) e.preventDefault() }}
      onWheel={() => { if (!engaged) engage() }}
      onMouseLeave={() => { handlers.current.onHoverArea(null); symbolHover.current = -1; linkHover.current = -1; setTip(null) }}
      onClick={(e) => {
        // The first click on an area zooms to it, as the renderer does once it is there.
        if (engaged || (e.target as HTMLElement).closest('.canvas-controls, .terrain-label, button')) return
        const v = view
        if (!v) return
        const b = e.currentTarget.getBoundingClientRect(), k = areaAt(d, model.current, v, e.clientX - b.left, e.clientY - b.top)
        if (k >= 0 && model.current.areaCell[k]! >= 0) engage((g) => zoomToCell(g, d, model.current.areaCell[k]!, 0))
      }}>
      <canvas ref={backdrop} className="terrain-lite" aria-hidden="true" />
      <div ref={box} className="terrain-canvas" aria-hidden="true" />
      {view && d.areas.map((a, k) => {
        const c = t.areaCell[k]!, cov = coverageOf(a)
        if (c < 0 || (!cov.hatched && !cov.ghost)) return null
        const q = cellRect(d, view, c)
        return (
          <div key={a.name} className={`terrain-fog${cov.hatched ? ' hatched' : ''}`} data-area={a.name} title={cov.text} aria-hidden="true" style={{ left: q.left, top: q.top, width: q.width, height: q.height }}>
            {cov.ghost && <span className="terrain-ghost" title={cov.text} />}
          </div>
        )
      })}
      {view && [...ghosts.shown.map((a) => ({ name: a.name, text: coverageOf(a).text })), ...(ghosts.rest.areas ? [{ name: `+${plural(ghosts.rest.areas, 'smaller area')}`, text: `${plural(ghosts.rest.areas, 'more area')} with no symbols ${ghosts.rest.areas === 1 ? 'holds' : 'hold'} ${plural(ghosts.rest.files, 'file')} the graph cannot see; the table lists them` }] : [])].map((g, i) => {
        const q = ghostRect(d, view, i)
        return <div key={g.name} className="terrain-fog empty" data-area={g.name} title={g.text} aria-hidden="true" style={{ left: q.left, top: q.top, width: q.width, height: q.height }}>{q.width >= 24 && <span className="fog-label">{visible(g.name)}</span>}</div>
      })}
      {placed.map((l) => <div key={l.key} className={`terrain-label ${l.kind}${l.centred ? ' centred' : ''}`} data-kind={l.kind} data-point={l.kind === 'symbol' ? l.index : undefined} data-at={l.at ? `${l.at[0].toFixed(1)},${l.at[1].toFixed(1)}` : undefined} data-box={l.kind === 'symbol' ? `${l.left.toFixed(1)},${l.top.toFixed(1)},${l.width.toFixed(1)},${l.height.toFixed(1)}` : undefined} title={l.title} style={{ left: l.centred ? l.left + l.width / 2 : l.left, top: l.top, ...(l.kind === 'area' ? { color: areaCss(l.index, 1) } : {}) }} aria-hidden="true">{l.kind === 'area' ? l.text.split(' ').map((x, i) => <span key={i}>{i ? ' ' : ''}{visible(x)}</span>) : l.kind === 'group' ? <><span>{visible(l.text)}</span>{l.sub && <span className="sub">{l.sub}</span>}</> : visible(l.text)}</div>)}
      {/* Moved lines and changes through members are not ringed (FR1762); a moved symbol slides in from where it was, as far as it is on screen now. */}
      {view && marks?.map((m) => UNDRAWN.has(m.change) ? null : (
        <i key={`${m.change}:${m.name}`} className={`time-mark ${m.change}`} data-change={m.change} data-name={m.name} aria-hidden="true"
          style={{ left: m.x * view.kx + view.bx, top: m.y * view.ky + view.by, ...(m.from ? { '--dx': `${(m.from[0] - m.x) * view.kx}px`, '--dy': `${(m.from[1] - m.y) * view.ky}px` } : {}) } as CSSProperties} />
      ))}
      {shown && (
        <div className="filter-chip" role="status">
          <span>{visible(filterLabel)}: <b>{shown.matched.toLocaleString('en')}</b> of {plural(d.n, 'symbol')}</span>
          <button type="button" onClick={onClear} aria-label="Clear filter" title="Clear filter">✕</button>
        </div>
      )}
      {shown && shown.matched === 0 && <div className="galaxy-empty" role="status">No symbol matches {visible(filterLabel)}.</div>}
      <div className="canvas-controls" role="toolbar" aria-label="Terrain controls">
        <button type="button" onClick={() => zoomBy(1.6)} aria-label="Zoom in" title="Zoom in">+</button>
        <button type="button" onClick={() => zoomBy(1 / 1.6)} aria-label="Zoom out" title="Zoom out">−</button>
        <button type="button" onClick={() => (cosmos.current && ready ? fit(300)(cosmos.current) : engage())} aria-label="Fit everything" title="Fit everything">⤢</button>
      </div>
      {view && drawOver?.(view)}
      {tip && <div className={`galaxy-tip${cardUp ? ' touch-tip' : ''}`} style={cardUp ? undefined : tipAt(tip)} role="status"><b>{visible(tip.title)}</b>{tip.lines.map((l, i) => <div key={i} className="dim">{visible(l)}</div>)}
        {cardUp && tip.index !== undefined && <button type="button" onClick={() => { const i = tip.index!; dismissCard(); handlers.current.onOpen(i) }}>Open card</button>}
        {cardUp && tip.index === undefined && tip.area !== undefined && t.areaCell[tip.area]! >= 0 && <button type="button" onClick={() => { const c = t.areaCell[tip.area!]!; dismissCard(); if (cosmos.current && ready) zoomToCell(cosmos.current, d, c); else engage((g) => zoomToCell(g, d, c, 0)) }}>Zoom to area</button>}
      </div>}
      <span hidden data-testid="terrain-strokes">{strokes.map((s: Stroke) => `${s.basis}:${s.pair.from}>${s.pair.to}`).join(' ')}</span>
    </div>
  )
}

/** Moves the camera so a cell fills most of the view; nothing else moves (FR1404). */
function zoomToCell(g: Cosmos, d: GalaxyData, c: number, duration = 400) {
  const r = d.cells.rects
  g.setZoomTransformByPointPositions(new Float32Array([sx(r[c * 4]!), sy(r[c * 4 + 1]!), sx(r[c * 4]! + r[c * 4 + 2]!), sy(r[c * 4 + 1]! + r[c * 4 + 3]!)]), duration, undefined, 0.07, false)
}
