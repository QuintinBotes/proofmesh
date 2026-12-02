// Where the graph's labels go (#742): each is put beside its own point at the first position that covers no other label and no point, inside the
// picture; with none free it takes the position that covers least. Pure, on pixels, so it is testable without a browser.
export type Side = 'below' | 'above' | 'right' | 'left'
export type Box = { x: number; y: number; w: number; h: number }
/** A label to place: its size, the point it names (centre `x`,`y`, radius `r`) and the sides it prefers, in order. */
export type LabelItem = { id: string; w: number; h: number; x: number; y: number; r: number; prefer?: Side[] }

const SIDES: Side[] = ['below', 'above', 'right', 'left']
const GAP = 4
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

/** The box of a label of size w x h at `side` of a point, `d` away from its centre. */
function at(i: LabelItem, side: Side, d: number): Box {
  return side === 'below' ? { x: i.x - i.w / 2, y: i.y + d, w: i.w, h: i.h }
    : side === 'above' ? { x: i.x - i.w / 2, y: i.y - d - i.h, w: i.w, h: i.h }
      : side === 'right' ? { x: i.x + d, y: i.y - i.h / 2, w: i.w, h: i.h }
        : { x: i.x - d - i.w, y: i.y - i.h / 2, w: i.w, h: i.h }
}

/** The box a point of radius r covers. */
export const dot = (p: { x: number; y: number; r: number }): Box => ({ x: p.x - p.r, y: p.y - p.r, w: 2 * p.r, h: 2 * p.r })

/** `dots` are everything drawn that no label may cover (every point, labelled or not, and the controls); `items` are placed in order, so the first has its way. */
export function placeLabels(items: LabelItem[], dots: Box[], bounds: { w: number; h: number }): Map<string, Box> {
  const placed = new Map<string, Box>()
  for (const i of items) {
    let best: Box | null = null, cost = Infinity
    search: for (let ring = 0; ring < 4; ring++) {
      for (const side of [...new Set([...(i.prefer ?? []), ...SIDES])]) {
        const b = at(i, side, i.r + GAP + ring * (i.h + 2))
        const padded: Box = { x: b.x - 2, y: b.y - 1, w: b.w + 4, h: b.h + 2 }
        const outside = b.w * b.h - overlap(b, { x: 0, y: 0, w: bounds.w, h: bounds.h })
        const c = [...placed.values()].reduce((n, o) => n + overlap(padded, o), 0) + dots.reduce((n, o) => n + overlap(padded, o), 0) + 4 * outside
        if (c < cost) { best = b; cost = c }
        if (c === 0) break search
      }
    }
    placed.set(i.id, best!)
  }
  return placed
}
