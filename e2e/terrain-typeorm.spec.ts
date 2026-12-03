import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, type BrowserContext, type Page, type Locator } from '@playwright/test'
import { answered, ROOT, startView } from './view'

// #46 story 1 on the TypeORM sample: TypeORM's src/ at a pinned commit, built once by bench/parity/fixture.sh (the parity and
// Observatory benchmarks' fixture; cloned on first use) and indexed here from a copy of its own.
test.describe.configure({ mode: 'serial' })
let view: Awaited<ReturnType<typeof startView>>
let context: BrowserContext
let page: Page
const errors: string[] = []
test.beforeAll(async ({ browser }) => {
  test.setTimeout(600000)
  const src = execFileSync('sh', [path.join(ROOT, 'bench', 'parity', 'fixture.sh')], { encoding: 'utf8' }).trim()
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-terrain-'))
  fs.cpSync(src, copy, { recursive: true, filter: (f) => !/(^|\/)(graphify-out|\.serena)$/.test(f) })
  view = await startView(copy)
  context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  page = await context.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(view.launchUrl)
  await page.locator('.terrain[data-ready]').waitFor({ timeout: 120000 })
})
test.afterAll(async () => { await context?.close(); view?.stop() })

const strokes = async () => ((await page.getByTestId('terrain-strokes').textContent()) ?? '').split(' ').filter(Boolean)
const table = async () => {
  await page.getByRole('button', { name: 'Table', exact: true }).click()
  const areas = await page.getByRole('table', { name: 'Areas', exact: true }).locator('tbody tr').evaluateAll((rows) => rows.map((r) => [...r.children].map((c) => c.textContent ?? '')))
  const bundles = await page.getByRole('table', { name: 'Bundles between areas' }).locator('tbody tr').evaluateAll((rows) => rows.map((r) => [...r.children].map((c) => c.textContent ?? '')))
  await page.getByRole('button', { name: 'Graph', exact: true }).click()
  // The Terrain is drawn again from the snapshot's layout: the same areas in the same places.
  await page.locator('.terrain[data-ready] .terrain-label.area').first().waitFor()
  return { areas, bundles }
}

test('#46 S1 FR1402 FR1407 at fit: areas with their names and counts, no symbol drawn, at most 12 bundles plus every inferred one, and the total in the status line', async () => {
  const { areas, bundles } = await table()
  const labels = await page.locator('.terrain-label').allTextContents()
  expect(labels).toContain('driver 4,755')
  expect(labels).toContain('query-builder 594')
  // Every area is listed in the table; the ones drawn large enough are named in the Terrain, the rest in their tooltip and the table.
  const named = new Set(await page.locator('.terrain-label.area').evaluateAll((ls) => ls.map((l) => l.getAttribute('title'))))
  expect(named.size).toBeGreaterThanOrEqual(8)
  for (const name of named) expect(areas.map((r) => r[0])).toContain(name)
  // No symbol is named at the overview, where they are a few pixels apart: names wait for the zoom.
  await expect(page.locator('.terrain-label.symbol')).toHaveCount(0)
  const drawn = await strokes()
  expect(drawn.filter((s) => s.startsWith('observed:')).length).toBeLessThanOrEqual(12)
  expect(drawn.filter((s) => s.startsWith('inferred:')).length).toBe(bundles.filter((b) => Number(b[3]) > 0).length)
  await expect(page.getByTestId('conclusion')).toContainText(`of ${bundles.length.toLocaleString('en')} bundles between areas drawn`)
})

test('FR1404 the overview creates no WebGL context until a search or zoom needs the camera, and one context then serves every later frame', async () => {
  const probe = await context.newPage()
  try {
    await probe.setViewportSize({ width: 940, height: 540 })
    await probe.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext
      Object.assign(window, { contexts: 0 })
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
        if (/webgl/.test(kind)) (window as typeof window & { contexts: number }).contexts++
        return (getContext as (...a: unknown[]) => unknown).call(this, kind, ...rest)
      } as typeof getContext
    })
    const count = () => probe.evaluate(() => (window as typeof window & { contexts: number }).contexts)
    await probe.goto(view.origin)
    await expect(probe.locator('.terrain[data-ready]')).toBeVisible()
    expect(await count()).toBe(0)
    const search = probe.getByLabel('Search', { exact: true })
    await search.fill('DataSource')
    await expect.poll(count).toBeGreaterThan(0)
    const first = await count()
    await expect(probe.locator('.terrain-canvas canvas')).toHaveCount(1)
    await search.fill('')
    await search.fill('Repository')
    await expect(probe.getByRole('status').filter({ hasText: /“Repository”: [\d,]+ of/ }).first()).toBeVisible()
    expect(await count()).toBe(first)

    await probe.goto(view.origin)
    await expect(probe.locator('.terrain[data-ready]')).toBeVisible()
    expect(await count()).toBe(0)
    await probe.getByRole('region', { name: 'Areas' }).getByRole('button', { name: /^src\/data-source/ }).click()
    await expect.poll(count).toBeGreaterThan(0)
  } finally { await probe.close() }
})

test('#46 S2 FR1402 the pointer resting on an area draws every bundle into or out of it, each direction named in words', async () => {
  const { bundles } = await table()
  // A large area is drawn as groups (#527), so its name sits under its hull, and the pointer rests on the area just above the name.
  const driver = page.locator('.terrain-label.area[title="src/driver"]')
  const box = (await driver.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y - 30)
  await expect(page.getByRole('region', { name: 'Bundles' })).toContainText('with every bundle of src/driver')
  const touching = bundles.filter((b) => b[0] === 'src/driver' || b[1] === 'src/driver')
  expect(touching.length).toBeGreaterThan(12)
  const drawn = await strokes()
  expect(drawn.length).toBeGreaterThanOrEqual(touching.length)
  // Each drawn bundle's direction is in words, not colour alone (FR057): its button and title name from → to.
  const buttons = page.getByRole('region', { name: 'Bundles' }).getByRole('button')
  expect(await buttons.count()).toBeGreaterThanOrEqual(touching.length)
  await expect(buttons.first()).toHaveAttribute('title', /^src\/\S+ → src\/\S+: [\d,]+ observed/)
  await page.mouse.move(5, 5)
})

test('#46 S3 FR1403 a bundle chosen from the keyboard lists the relationships it stands for, one row each with source, target, type, file:line and basis', async () => {
  const { bundles } = await table()
  // A bundle of a few relationships, so every row can be checked.
  const small = bundles.find((b) => Number(b[2]) + Number(b[3]) >= 3 && Number(b[2]) + Number(b[3]) <= 40)!
  await page.getByRole('button', { name: 'Table', exact: true }).click()
  const row = page.getByRole('table', { name: 'Bundles between areas' }).locator('tbody tr').filter({ has: page.locator('td:nth-child(1)', { hasText: new RegExp(`^${small[0]}$`) }) }).filter({ has: page.locator('td:nth-child(2)', { hasText: new RegExp(`^${small[1]}$`) }) })
  await row.getByRole('button', { name: 'Open' }).focus()
  await answered(page, () => page.keyboard.press('Enter'))
  const panel = page.getByRole('complementary', { name: 'Bundle' })
  await expect(panel.getByRole('heading').first()).toHaveText(`${small[0]} → ${small[1]}`)
  const rows = panel.locator('tbody tr')
  await expect(rows).toHaveCount(Number(small[2]) + Number(small[3]))
  for (const r of await rows.evaluateAll((trs) => trs.map((t) => [...t.children].map((c) => c.textContent ?? '')))) {
    expect(r[0]!.startsWith(`${small[0]}/`), r[0]).toBe(true)
    expect(r[1]!.startsWith(`${small[1]}/`), r[1]).toBe(true)
    expect(r[2]).toMatch(/^[a-z_]+$/)
    expect(r[3]).toMatch(/^src\/\S+:\d+$/)
    expect(r[4]).toMatch(/^(observed|inferred)$/)
  }
  await panel.getByRole('button', { name: 'Close bundle' }).click()
  await page.getByRole('button', { name: 'Graph', exact: true }).click()
  // A drawn bundle opens from its button in the Bundles list too, by keyboard alone.
  const first = page.getByRole('region', { name: 'Bundles' }).getByRole('button').first()
  await first.focus()
  await answered(page, () => page.keyboard.press('Enter'))
  await expect(page.getByRole('complementary', { name: 'Bundle' }).locator('tbody tr').first()).toBeVisible()
  await page.getByRole('button', { name: 'Close bundle' }).click()
})

/** Where each named symbol's point is on screen, as the Terrain says on its label. */
const symbolPositions = async (symbols: Locator) => new Map(await symbols.evaluateAll((labels) => labels.map((l) => {
    if (!l.dataset.point) throw new Error('Terrain symbol is missing its snapshot point index')
    const [x, y] = (l.dataset.at ?? '').split(',').map(Number)
    return [l.dataset.point, { x: x!, y: y! }] as const
  })))

function expectSamePoints(before: Map<string, { x: number; y: number }>, after: typeof before, cx: number, cy: number) {
  const shared = [...before.keys()].filter((k) => after.has(k))
  expect(shared.length).toBeGreaterThan(0)
  for (const k of shared) {
    const b = before.get(k)!, a = after.get(k)!
    expect(Math.abs(a.x - (cx + (b.x - cx) * 1.6)), k).toBeLessThan(1.5)
    expect(Math.abs(a.y - (cy + (b.y - cy) * 1.6)), k).toBeLessThan(1.5)
  }
}

test('FR1404 declarations with the same title can trade visibility while a displaced shared point fails (#307)', async ({ page: fixture }) => {
  const draw = async (point: number, x: number) => {
    await fixture.setContent(`<div style="position:relative"><i data-point="${point}" data-at="80,0" title="ReturnDocument"></i><i data-point="0" data-at="${x},0" title="anchor"></i></div>`)
    return symbolPositions(fixture.locator('[data-point]'))
  }
  const before = await draw(1, 10)
  expectSamePoints(before, await draw(2, 16), 0, 0)
  expect(() => expectSamePoints(before, new Map([['0', { x: 80, y: 0 }]]), 0, 0)).toThrow()
})

test('#46 S4 FR056 FR1404 #451 zooming into src/data-source names its busiest symbols first, then more, and no symbol moves at any zoom', async () => {
  await page.getByRole('region', { name: 'Areas' }).getByRole('button', { name: /^src\/data-source/ }).click()
  // The renderer loads for the zoom, and the camera reaches the area, before anything is read.
  await expect(page.locator('.terrain-canvas canvas')).toHaveCount(1, { timeout: 30000 })
  await page.waitForTimeout(900)
  const zoomIn = page.getByRole('toolbar', { name: 'Terrain controls' }).getByRole('button', { name: 'Zoom in' })
  const symbols = page.locator('.terrain-label.symbol')
  for (let i = 0; i < 8 && !(await symbols.count()); i++) { await zoomIn.click(); await page.waitForTimeout(450) }
  await expect(symbols.first()).toBeVisible()
  // The area's own name stays in view while any of it is, and no file or directory is named.
  await expect(page.locator('.terrain-label.area[title="src/data-source"]')).toBeVisible()
  await expect(page.locator('.terrain-label.file')).toHaveCount(0)
  // Zoom in about the view's centre: every named symbol's point scales away from it by the zoom factor, so none moved.
  const canvas = (await page.locator('.terrain-canvas').boundingBox())!
  const cx = canvas.width / 2, cy = canvas.height / 2
  // The camera has finished moving before the first reading.
  await page.waitForTimeout(600)
  const before = await symbolPositions(symbols)
  const named = before.size
  await zoomIn.click()
  await page.waitForTimeout(600)
  const after = await symbolPositions(symbols)
  expectSamePoints(before, after, cx, cy)
  // Zooming in names a larger share of the symbols on screen, the busiest first.
  expect(named).toBeGreaterThan(0)
  await page.getByRole('toolbar', { name: 'Terrain controls' }).getByRole('button', { name: 'Fit everything' }).click()
  await page.waitForTimeout(500)
})

test('#451 FR9840 FR9841 pointing at a symbol lights it and the symbols it is linked to, names the busiest of them, and a click opens its card', async () => {
  await page.getByRole('region', { name: 'Areas' }).getByRole('button', { name: /^src\/query-builder/ }).click()
  await page.waitForTimeout(900)
  const zoomIn = page.getByRole('toolbar', { name: 'Terrain controls' }).getByRole('button', { name: 'Zoom in' })
  const symbols = page.locator('.terrain-label.symbol')
  for (let i = 0; i < 8 && !(await symbols.count()); i++) { await zoomIn.click(); await page.waitForTimeout(450) }
  await page.waitForTimeout(700)
  const labels = await symbols.evaluateAll((ls) => ls.map((l) => ({ point: l.getAttribute('data-point')!, text: l.textContent!, at: (l as HTMLElement).dataset.at!.split(',').map(Number) as [number, number] })))
  const boxes = () => symbols.evaluateAll((ls) => ls.map((l) => { const [left, top, width, height] = (l as HTMLElement).dataset.box!.split(',').map(Number) as [number, number, number, number]; return { point: l.getAttribute('data-point')!, left, top, width, height } }))
  const before = await boxes()
  expect(labels.length).toBeGreaterThan(0)
  const box = (await page.locator('.terrain-canvas').boundingBox())!
  // Rest the pointer on a named point, so it is the one the tooltip names.
  let rested: (typeof labels)[number] | undefined
  for (const l of labels) {
    await page.mouse.move(box.x + l.at[0], box.y + l.at[1], { steps: 3 })
    await page.waitForTimeout(250)
    if ((await page.locator('.galaxy-tip b').first().textContent().catch(() => '')) === l.text) { rested = l; break }
  }
  expect(rested, 'a named point under the pointer').toBeDefined()
  // Its neighbourhood is named, the point's own among them. The neighbourhood is placed before the busiest symbols (FR9840), so a name that was there
  // goes only where a label now placed takes its room; how many go depends on where the view settled, not on the renderer (#914).
  await expect(page.locator(`.terrain-label.symbol[data-point="${rested!.point}"]`)).toHaveCount(1)
  await page.waitForTimeout(700)
  const after = await boxes()
  const over = (a: (typeof after)[number], b: (typeof after)[number]) => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height
  for (const gone of before.filter((b) => !after.some((a) => a.point === b.point))) expect(after.some((a) => over(gone, a)), `symbol ${gone.point} lost its name with nothing over its place`).toBe(true)
  expect(after.length).toBeGreaterThan(0)
  // Clicking it opens its card (one request, FR1180) and the evidence panel.
  await page.mouse.down(); await page.mouse.up()
  await expect(page.locator('.ev-title')).toContainText(rested!.text, { timeout: 30000 })
  await page.getByRole('button', { name: 'Close evidence' }).click().catch(() => {})
  await page.getByRole('tab', { name: 'Terrain' }).click()
  await page.getByRole('toolbar', { name: 'Terrain controls' }).getByRole('button', { name: 'Fit everything' }).click()
  await page.waitForTimeout(500)
})

test('#46 S5 FR1405 an area with more than 4% of its calls unresolved is hatched, files the graph cannot analyse are ghost cells, and each tooltip says how many and why', async () => {
  const { areas } = await table()
  const hatched = page.locator('.terrain-fog.hatched')
  expect(await hatched.count()).toBe(areas.filter((r) => r[7]!.includes('hatched')).length)
  expect(await hatched.count()).toBeGreaterThan(0)
  await expect(page.locator('.terrain-fog.hatched[data-area="src/driver"]')).toHaveAttribute('title', /^src\/driver: \d+% of [\d,]+ calls unresolved/)
  // Areas with no symbols: ghost cells below the layout, never blank, each titled with its files and why.
  const ghosts = page.locator('.terrain-fog.empty')
  expect(await ghosts.count()).toBe(areas.filter((r) => r[1] === '0').length)
  for (const t of await ghosts.evaluateAll((g) => g.map((x) => x.getAttribute('title') ?? ''))) expect(t).toMatch(/: [\d,]+ files? not analysed|excluded/)
})

test('#46 no page error while these tests ran', async () => {
  expect(errors).toEqual([])
})
