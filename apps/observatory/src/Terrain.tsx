import type { Graph as Cosmos } from '@cosmos.gl/graph'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ghostAreas, matchIndices, shortName, type GalaxyData } from './galaxyData'
import { OVERLAY_RGB } from './diff'
import { areaCss, areaRGB, cellRect, coverageOf, drawnStrokes, FRAME, GHOST_SIDE, GHOST_Y, GHOSTS, ghostRect, labels as labelsOf, MATCH, POINT, pairText, symbolSide, type Label, type Pair, type Stroke, type Terrain as Model, type View } from './terrainModel'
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

/** Symbols are drawn once their cell is this many pixels across (FR1404); before that the areas, directories and files stand for them. */
const POINTS_PX = 4
/** An area's cells and symbols are asked for once its cell is this many pixels across on both sides (#424): small enough that its directories and files can be named, as large as the overview needs. */
const AREA_PX = 120
/** The layout's units to cosmos.gl's space (4096 on a side): the frame and the ghost row fit inside it with a margin. */
const MARGIN = 148
const BOTTOM = GHOST_Y + GHOST_SIDE
const SCALE = (4096 - 2 * MARGIN) / BOTTOM
const sx = (x: number) => MARGIN + x * SCALE
const sy = (y: number) => MARGIN + (BOTTOM - y) * SCALE
/** The share of the box left empty on each side when the whole map is fitted. */
const FIT_PAD = 0.04
/** The least a match is drawn across, in pixels. */
const MATCH_PX = 6

/** The layout's extent to fit: the frame, and the ghost row with room for its labels when there is one. */
const extent = (ghosts: boolean) => (ghosts ? GHOST_Y + GHOST_SIDE + FRAME * 0.04 : FRAME)

/**
 * Where the map sits before the renderer loads: the whole frame (and the ghost row, when there is one) fitted to the box by the
 * renderer's own rule (its fit padding is a share of each side), so nothing moves when it takes over.
 */
function fitView(width: number, height: number, ghosts: boolean): View {
  const h = extent(ghosts), k = Math.min((width * (1 - 2 * FIT_PAD)) / FRAME, (height * (1 - 2 * FIT_PAD)) / h)
  return { kx: k, bx: width / 2 - (k * FRAME) / 2, ky: k, by: height / 2 - (k * h) / 2, width, height }
}

/** The corners the renderer fits, in its space. */
const fitCorners = (ghosts: boolean) => new Float32Array([sx(0), sy(0), sx(FRAME), sy(extent(ghosts))])

/** The deepest cell holding a layout position, or -1. */
function cellAt(d: GalaxyData, m: Model, lx: number, ly: number) {
  const r = d.cells.rects
  let at = -1
  for (let c = 0; c < m.cellArea.length; c++) if (m.cellDepth[c]! >= 0 && (at < 0 || m.cellDepth[c]! >= m.cellDepth[at]!) && lx >= r[c * 4]! && lx <= r[c * 4]! + r[c * 4 + 2]! && ly >= r[c * 4 + 1]! && ly <= r[c * 4 + 1]! + r[c * 4 + 3]!) at = c
  return at
}

/**
 * The map under the points: each area as a rounded cell tinted in its colour, the directories and files named on screen inside it
 * (FR1404), and, before the renderer has loaded, the bundles and symbols too, which the renderer draws once it is there.
 */
function drawBackdrop(cv: HTMLCanvasElement, v: View, d: GalaxyData, t: Model, o: { named: Label[]; hover: number | null; lite: boolean; strokes: Stroke[]; overlay?: Uint8Array | null }) {
  const ratio = window.devicePixelRatio || 1
  cv.width = Math.round(v.width * ratio); cv.height = Math.round(v.height * ratio)
  const g = cv.getContext('2d')
  if (!g) return
  g.setTransform(ratio, 0, 0, ratio, 0, 0)
  const round = (x: number, y: number, w: number, h: number, r: number) => { g.beginPath(); g.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2)); }
  const onScreen = (q: { left: number; top: number; width: number; height: number }) => q.left < v.width && q.top < v.height && q.left + q.width > 0 && q.top + q.height > 0
  // Directories and files whose names are drawn, faintest.
  for (const l of o.named) {
    if (l.kind !== 'dir' && l.kind !== 'file') continue
    const q = cellRect(d, v, l.index), k = t.cellArea[l.index]!
    if (k < 0) continue
    round(q.left + 0.5, q.top + 0.5, q.width - 1, q.height - 1, 3)
    g.fillStyle = areaCss(k, l.kind === 'file' ? 0.07 : 0.04); g.fill()
    g.strokeStyle = areaCss(k, 0.22); g.lineWidth = 1; g.stroke()
  }
  d.areas.forEach((a, k) => {
    const c = t.areaCell[k]!
    if (c < 0 || !a.count) return
    const q = cellRect(d, v, c)
    if (!onScreen(q)) return
    const hot = o.hover === k
    round(q.left + 0.5, q.top + 0.5, q.width - 1, q.height - 1, Math.min(10, q.width / 8))
    g.fillStyle = areaCss(k, hot ? 0.2 : 0.11); g.fill()
    g.strokeStyle = areaCss(k, hot ? 0.9 : 0.5); g.lineWidth = hot ? 2 : 1; g.stroke()
  })
  if (!o.lite) return
  // Symbols once their cell is POINTS_PX across, then the bundles over them: the renderer's look, flat.
  const side = symbolSide(d, v)
  if (side >= POINTS_PX) {
    let from = 0
    d.areas.forEach((a, k) => {
      const to = from + a.count
      if (a.count && (!d.more || d.more.has(k))) {
        for (let i = from; i < to; i++) {
          const mark = o.overlay?.[i]
          g.fillStyle = mark ? `rgb(${OVERLAY_RGB[mark]!.map((x) => Math.round(x * 255)).join()})` : areaCss(k, 0.95)
          g.beginPath(); g.arc(d.positions[i * 2]! * v.kx + v.bx, d.positions[i * 2 + 1]! * v.ky + v.by, Math.max(1, side * POINT), 0, 2 * Math.PI); g.fill()
        }
      }
      from = to
    })
  }
  const anchor = (k: number) => { const q = cellRect(d, v, t.areaCell[k]!); return [q.left + q.width / 2, q.top + q.height / 2] as const }
  const max = Math.max(1, ...t.pairs.map((p) => p.observed + p.inferred))
  for (const { pair, basis, count } of o.strokes) {
    if (t.areaCell[pair.from]! < 0 || t.areaCell[pair.to]! < 0) continue
    const [x0, y0] = anchor(pair.from), [x1, y1] = anchor(pair.to), weight = Math.log(1 + count) / Math.log(1 + max)
    const mx = (x0 + x1) / 2 - (y1 - y0) * 0.18, my = (y0 + y1) / 2 + (x1 - x0) * 0.18
    g.strokeStyle = areaCss(pair.from, 0.3 + 0.6 * weight); g.fillStyle = g.strokeStyle
    g.lineWidth = linkWidth(weight)
    g.setLineDash(basis === 'inferred' ? [7, 5] : [])
    g.beginPath(); g.moveTo(x0, y0); g.quadraticCurveTo(mx, my, x1, y1); g.stroke()
    const a = Math.atan2(y1 - my, x1 - mx), L = 6 + g.lineWidth * 2
    g.setLineDash([]); g.beginPath(); g.moveTo(x1, y1)
    g.lineTo(x1 - L * Math.cos(a - 0.4), y1 - L * Math.sin(a - 0.4)); g.lineTo(x1 - L * Math.cos(a + 0.4), y1 - L * Math.sin(a + 0.4)); g.fill()
  }
}
/** A bundle's width in pixels, 1.5 to 5, by its share of the strongest. */
const linkWidth = (weight: number) => 1.5 + 3.5 * weight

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
  const [tip, setTip] = useState<{ x: number; y: number; title: string; lines: string[] } | null>(null)
  const [shown, setShown] = useState<{ matched: number } | null>(null)
  const sync = useRef<{ search: (picked: number[] | null) => void; grow: (m: Model) => void; links: (s: Stroke[], pairs: Pair[]) => void; paint: () => void } | null>(null)
  const symbolHover = useRef(-1), linkHover = useRef(-1), strokesNow = useRef<Stroke[]>([]), linkStrokes = useRef<Stroke[]>([])
  const hoverNow = useRef<() => void>(() => {})

  // The drawn bundles follow the area the pointer rests on (FR1402).
  const strokes = drawnStrokes(t.pairs, hoverArea)
  strokesNow.current = strokes
  const strokeKey = strokes.map((x) => `${x.basis}${x.pair.from}>${x.pair.to}`).join()
  const hasGhosts = ghostAreas(d.areas, GHOSTS).shown.length > 0

  useEffect(() => {
    const host = box.current
    if (!host || !engaged) return
    let stop = () => {}, cancelled = false
    const build = (Graph: typeof import('@cosmos.gl/graph').Graph): (() => void) => {
      const A = d.areas.length, N = d.n
      const side = Math.max(1, (FRAME * 0.85) / Math.sqrt(Math.max(1, N)))
      // A point's diameter in cosmos's space: POINT of its cell's side, twice over.
      const base = 2 * side * POINT * SCALE
      const pos = new Float32Array((N + A) * 2), colors = new Float32Array((N + A) * 4), sizes = new Float32Array(N + A)
      const shownAt = new Uint8Array(N)
      const loaded = new Set<number>(), placed = new Set<number>(), asking = new Set<number>()
      let matches: Set<number> | null = null, g: Cosmos | undefined, dead = false, frame = 0, zoomK = 0
      try {
        g = new Graph(host, {
          backgroundColor: [0, 0, 0, 0], enableSimulation: false, enableDrag: false, fitViewOnInit: false, rescalePositions: false, transitionDuration: 0,
          scalePointsOnZoom: true, pointOpacity: 1, pointDefaultStrokeWidth: 0, renderHoveredPointRing: true, hoveredPointRingColor: '#ffffff', focusedPointRingColor: MATCH,
          curvedLinks: true, curvedLinkWeight: 0.8, curvedLinkControlPointDistance: 0.2, linkBlending: true, linkOpacity: 1, linkVisibilityDistanceRange: [0, 1], linkVisibilityMinTransparency: 1,
          linkDashLength: 7, linkDashGap: 5, linkArrowsSizeScale: 1.5, hoveredLinkWidthIncrease: 2, hoveredPointCursor: 'pointer', hoveredLinkCursor: 'pointer', showFPSMonitor: false, attribution: '',
          onZoom: () => update(),
          onPointMouseOver: (i) => { if (i < N && shownAt[i]) { symbolHover.current = i; handlers.current.onHover?.(i); hoverNow.current() } },
          onPointMouseOut: () => { if (symbolHover.current >= 0) { symbolHover.current = -1; handlers.current.onHover?.(null); hoverNow.current() } },
          onLinkMouseOver: (i) => { linkHover.current = i; hoverNow.current() },
          onLinkMouseOut: () => { linkHover.current = -1; hoverNow.current() },
          onLinkClick: (i) => { const s = linkStrokes.current[i]; if (s) handlers.current.onBundle(s.pair) },
          onClick: (i) => {
            if (i !== undefined && i < N && shownAt[i]) { picked(i); return handlers.current.onOpen(i) }
            if (linkHover.current >= 0) return
            const v = viewOf(), c = cellAt(d, model.current, (mouse.current.x - v.bx) / v.kx, (mouse.current.y - v.by) / v.ky)
            if (c >= 0) zoomToCell(g!, d, c, 400)
          },
        })
      } catch {
        handlers.current.onWebGlFailure()
        return () => {}
      }
      cosmos.current = g
      const graph = g
      const viewOf = (): View => {
        const o = graph.spaceToScreenPosition([sx(0), sy(0)]), e = graph.spaceToScreenPosition([sx(FRAME), sy(FRAME)])
        return { kx: (e[0] - o[0]) / FRAME, bx: o[0], ky: (e[1] - o[1]) / FRAME, by: o[1], width: host.offsetWidth, height: host.offsetHeight }
      }
      const picked = (i: number | undefined) => graph.setConfigPartial({ focusedPointIndex: i })
      /** Each area's anchor, in the middle of its cell, which its bundles join. */
      const anchors = () => {
        const m = model.current, r = d.cells.rects
        for (let k = 0; k < A; k++) {
          const c = m.areaCell[k]!
          if (c < 0) continue
          pos[(N + k) * 2] = sx(r[c * 4]! + r[c * 4 + 2]! / 2); pos[(N + k) * 2 + 1] = sy(r[c * 4 + 1]! + r[c * 4 + 3]! / 2)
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
      /** Colours and sizes: the symbols of the areas the zoom has reached, the matches over them at any zoom, the changed ones in their change's colour. */
      const paint = () => {
        const searching = !!matches, k = Math.max(zoomK, 1e-4), matchSize = Math.max(base * 1.5, MATCH_PX / k)
        const moved = place()
        let from = 0
        d.areas.forEach((a, area) => {
          const to = from + a.count, on = a.count > 0 && loaded.has(area) && (!d.more || d.more.has(area)), rgb = areaRGB(area)
          for (let i = from; i < to; i++) {
            // A point whose area has not arrived has no name yet, and is not drawn.
            const mark = pointOverlay.current?.[i]
            shownAt[i] = on && d.names[i] ? 1 : 0
            if (!shownAt[i]) put(i, rgb, 0, 0)
            else if (mark) put(i, OVERLAY_RGB[mark]!, 1, base * 1.4)
            else put(i, rgb, searching ? 0.28 : 0.95, base)
          }
          from = to
        })
        if (matches) for (const i of matches) { shownAt[i] = 1; put(i, [1, 0.83, 0.43], 1, matchSize) }
        if (moved) graph.setPointPositions(pos, true)
        graph.setPointColors(colors); graph.setPointSizes(sizes)
        graph.render(0, 0)
      }
      const wire = (s: Stroke[], pairs: Pair[]) => {
        const m = model.current
        const live = s.filter((x) => m.areaCell[x.pair.from]! >= 0 && m.areaCell[x.pair.to]! >= 0)
        const max = Math.max(1, ...pairs.map((p) => p.observed + p.inferred))
        const links = new Float32Array(live.length * 2), lc = new Float32Array(live.length * 4), lw = new Float32Array(live.length), ls = new Float32Array(live.length)
        live.forEach(({ pair, basis, count }, k) => {
          const weight = Math.log(1 + count) / Math.log(1 + max), rgb = areaRGB(pair.from)
          links.set([N + pair.from, N + pair.to], k * 2); lc.set([rgb[0], rgb[1], rgb[2], 0.3 + 0.6 * weight], k * 4); lw[k] = linkWidth(weight); ls[k] = basis === 'inferred' ? 1 : 0
        })
        // The link indices the renderer reports are the drawn strokes' (unplaceable ones are dropped from both).
        linkStrokes.current = live
        graph.setLinks(links); graph.setLinkColors(lc); graph.setLinkWidths(lw); graph.setLinkStyles(ls); graph.setLinkArrows(live.map(() => true))
        graph.render(0, 0)
      }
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
            // The areas on screen are asked for as the zoom reaches them (#424): a cell big enough to name its files, or points big enough to draw.
            if (!drawPoints && !(q.width >= AREA_PX && q.height >= AREA_PX)) return
            if (d.more && !d.more.has(a)) {
              if (!asking.has(a)) { asking.add(a); d.more.ensure([a]).then(() => { if (!dead) update() }, () => { /* the area stays unread; search and the tables say what they can */ }) }
              return
            }
            if (drawPoints) loaded.add(a)
          })
          // A match keeps a few pixels' width as the zoom changes.
          const resize = !!matches?.size && Math.abs(k - zoomK) > zoomK * 0.04
          zoomK = k
          if (loaded.size > before || resize) paint()
        })
      }
      sync.current = {
        search: (list) => { matches = list && new Set(list); paint() }, paint,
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
        const ghosts = ghostAreas(d.areas, GHOSTS).shown.length > 0
        graph.setZoomTransformByPointPositions(fitCorners(ghosts), 0, undefined, FIT_PAD, false)
        // The fit is a transition of no length, which lands a frame or two later: ready once the map is where the first view put it.
        const want = fitView(host.offsetWidth, host.offsetHeight, ghosts)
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
      return () => { dead = true; cancelAnimationFrame(frame); resize.disconnect(); try { graph.destroy() } catch { /* the context is already gone */ } delete host.dataset.drawn; cosmos.current = null; sync.current = null; symbolHover.current = -1; linkHover.current = -1; setReady(false) }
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
      const v = fitView(width, height, hasGhosts)
      setView(v)
      // The areas big enough on screen to name their directories and files are asked for, as the renderer does once it is there (#424).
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
  }, [d, t, engaged, hasGhosts])
  const placed: Label[] = view ? labelsOf(d, t, view) : []
  useEffect(() => {
    const cv = backdrop.current
    if (cv && view) drawBackdrop(cv, view, d, model.current, { named: placed, hover: hoverArea, lite: !(engaged && ready), strokes: strokesNow.current, overlay })
  })

  // The pointer rests on a symbol, else a bundle, else the deepest cell it is over: its area's bundles are drawn, and a tip names it.
  hoverNow.current = () => {
    const { x, y } = mouse.current, m = model.current
    const i = symbolHover.current
    if (i >= 0) {
      handlers.current.onHoverArea(d.area[i]!)
      return setTip({ x, y, title: shortName(d.names[i]!), lines: [d.names[i]!, d.areas[d.area[i]!]!.name, ...(notes.current.has(i) ? [notes.current.get(i)!] : [])] })
    }
    const s = linkHover.current >= 0 ? linkStrokes.current[linkHover.current] : undefined
    if (s) return setTip({ x, y, title: s.basis === 'inferred' ? 'Inferred bundle, dashed' : 'Observed bundle, solid', lines: [pairText(d, s.pair), 'Click to list its relationships'] })
    const v = view
    if (!v) return
    const at = cellAt(d, m, (x - v.bx) / v.kx, (y - v.by) / v.ky)
    if (at < 0) { handlers.current.onHoverArea(null); return setTip(null) }
    const k = m.cellArea[at]!, a = d.areas[k]!, cov = coverageOf(a)
    handlers.current.onHoverArea(k)
    setTip({ x, y, title: m.cellDepth[at] === 0 ? a.name : m.paths[at]!, lines: [plural(d.cells.count[at]!, 'symbol'), ...(cov.text && m.cellDepth[at] === 0 ? [cov.text] : [])] })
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
    let later = 0
    const soon = requestAnimationFrame(() => { later = window.setTimeout(() => sync.current?.search(picked), 0) })
    return () => { cancelAnimationFrame(soon); clearTimeout(later) }
  }, [query, overlay, d, ready])

  useEffect(() => { const g = cosmos.current; if (g && ready && focusArea !== null && t.areaCell[focusArea]! >= 0) zoomToCell(g, d, t.areaCell[focusArea]!) }, [focusArea, ready, d])
  useEffect(() => { const g = cosmos.current; if (g && ready && show) zoomToCell(g, d, show.cell) }, [show?.key, ready])

  const zoomBy = (f: number) => { const g = cosmos.current; if (g && ready) g.setZoomLevel(g.getZoomLevel() * f, 250, false); else engage((c) => c.setZoomLevel(c.getZoomLevel() * f, 0, false)) }
  const fit = (duration: number) => (g: Cosmos) => g.setZoomTransformByPointPositions(fitCorners(hasGhosts), duration, undefined, FIT_PAD, false)
  const filterLabel = focusArea !== null ? `Area ${d.areas[focusArea]!.name}` : `“${query.trim()}”`
  const ghosts = ghostAreas(d.areas, GHOSTS)
  return (
    <div className="terrain" data-ready={fitted || ready || undefined} data-snapshot={d.snapshotId} onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); mouse.current = { x: e.clientX - r.left, y: e.clientY - r.top }; hoverNow.current() }}
      onPointerDown={() => { if (!engaged) engage() }} onWheel={() => { if (!engaged) engage() }}
      onMouseLeave={() => { handlers.current.onHoverArea(null); symbolHover.current = -1; linkHover.current = -1; setTip(null) }}
      onClick={(e) => {
        // The first click on a cell zooms to it, as the renderer does once it is there.
        if (engaged || (e.target as HTMLElement).closest('.canvas-controls, .terrain-label, button')) return
        const v = view
        if (!v) return
        const b = e.currentTarget.getBoundingClientRect(), at = cellAt(d, model.current, (e.clientX - b.left - v.bx) / v.kx, (e.clientY - b.top - v.by) / v.ky)
        if (at >= 0) engage((g) => zoomToCell(g, d, at, 0))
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
        const q = ghostRect(view, i)
        return <div key={g.name} className="terrain-fog empty" data-area={g.name} title={g.text} aria-hidden="true" style={{ left: q.left, top: q.top, width: q.width, height: q.height }}>{q.width >= 40 && <span className="fog-label">{visible(g.name)}</span>}</div>
      })}
      {placed.map((l) => <div key={l.key} className={`terrain-label ${l.kind}${l.height > 16 ? ' stacked' : ''}`} data-kind={l.kind} data-point={l.kind === 'symbol' ? l.index : undefined} title={l.title} style={{ left: l.kind === 'symbol' ? l.left + l.width / 2 : l.left, top: l.top, ...(l.kind === 'area' ? { color: areaCss(l.index, 1) } : {}) }} aria-hidden="true">{l.kind === 'area' ? l.text.split(' ').map((x, i) => <span key={i}>{i ? ' ' : ''}{visible(x)}</span>) : visible(l.text)}</div>)}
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
      {tip && <div className="galaxy-tip" style={{ left: tip.x + 14, top: tip.y + 14 }} role="status"><b>{visible(tip.title)}</b>{tip.lines.map((l, i) => <div key={i} className="dim">{visible(l)}</div>)}</div>}
      <span hidden data-testid="terrain-strokes">{strokes.map((s: Stroke) => `${s.basis}:${s.pair.from}>${s.pair.to}`).join(' ')}</span>
    </div>
  )
}

/** Moves the camera so a cell fills most of the view; nothing else moves (FR1404). */
function zoomToCell(g: Cosmos, d: GalaxyData, c: number, duration = 400) {
  const r = d.cells.rects
  g.setZoomTransformByPointPositions(new Float32Array([sx(r[c * 4]!), sy(r[c * 4 + 1]!), sx(r[c * 4]! + r[c * 4 + 2]!), sy(r[c * 4 + 1]! + r[c * 4 + 3]!)]), duration, undefined, 0.07, false)
}
