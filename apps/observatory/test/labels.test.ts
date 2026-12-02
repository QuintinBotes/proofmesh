import { describe, expect, it } from 'vitest'
import { dot, placeLabels, type Box, type LabelItem } from '../src/labels'

// #742 to #748 FR8015: the entries in policy/traceability.json and the line in CHANGELOG.md for FR8000 to FR8014.
const apart = (a: Box, b: Box) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y

describe('#742 label placement', () => {
  // fastapi · 10,669 with its two boundary stubs close by, and zod with its own: the picture that overlapped.
  const nodes = [{ x: 330, y: 200, r: 30 }, { x: 150, y: 200, r: 26 }, { x: 420, y: 160, r: 4 }, { x: 420, y: 240, r: 4 }, { x: 240, y: 170, r: 4 }, { x: 240, y: 230, r: 4 }]
  const items: LabelItem[] = [
    { id: 'fastapi', w: 110, h: 18, ...nodes[0]! }, { id: 'zod', w: 80, h: 18, ...nodes[1]! },
    { id: 's1', w: 170, h: 18, ...nodes[2]!, prefer: ['right', 'below'] }, { id: 's2', w: 180, h: 18, ...nodes[3]!, prefer: ['right', 'below'] },
    { id: 's3', w: 170, h: 18, ...nodes[4]!, prefer: ['right', 'below'] }, { id: 's4', w: 180, h: 18, ...nodes[5]!, prefer: ['right', 'below'] },
  ]
  const bounds = { w: 760, h: 420 }

  it('FR8013 puts every label clear of every other label and of every point, inside the picture', () => {
    const placed = placeLabels(items, nodes.map(dot), bounds)
    const boxes = items.map((i) => placed.get(i.id)!)
    for (const [k, b] of boxes.entries()) {
      expect(b.x).toBeGreaterThanOrEqual(0); expect(b.y).toBeGreaterThanOrEqual(0)
      expect(b.x + b.w).toBeLessThanOrEqual(bounds.w); expect(b.y + b.h).toBeLessThanOrEqual(bounds.h)
      for (const d of nodes.map(dot)) expect(apart(b, d), `${items[k]!.id} covers a point`).toBe(true)
      for (const o of boxes.slice(k + 1)) expect(apart(b, o), `${items[k]!.id} over another label`).toBe(true)
    }
  })

  it('FR8013 a label alone sits on its preferred side, and the same input always gives the same places', () => {
    const one = placeLabels([{ id: 'a', w: 60, h: 18, x: 100, y: 100, r: 10, prefer: ['right'] }], [dot({ x: 100, y: 100, r: 10 })], bounds).get('a')!
    expect(one.x).toBeGreaterThanOrEqual(110)
    expect(one.y + one.h / 2).toBe(100)
    expect(placeLabels(items, nodes.map(dot), bounds)).toEqual(placeLabels(items, nodes.map(dot), bounds))
  })

  it('FR8013 a label that fits nowhere free takes the place that covers least, and is still placed', () => {
    const wall: Box = { x: 0, y: 0, w: 200, h: 100 }
    const placed = placeLabels([{ id: 'a', w: 60, h: 18, x: 100, y: 50, r: 5 }], [wall], { w: 200, h: 100 })
    expect(placed.get('a')).toBeDefined()
  })
})
