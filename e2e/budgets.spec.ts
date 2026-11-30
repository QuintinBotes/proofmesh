import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { ROOT, serveView, startView } from './view'

/** The fixture's galaxy replaced by a synthetic one of n symbols, as the Observatory benchmark does (#41); its points map to the fixture's ids. */
async function syntheticView(n: number) {
  const first = await startView()
  const session = await fetch(`${first.origin}/session`, { method: 'POST', headers: { Origin: first.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: new URL(first.launchUrl).hash.slice(3) }) })
  const cookie = /pm_session=[0-9a-f]+/.exec(session.headers.get('set-cookie') ?? '')![0]
  await fetch(`${first.origin}/api/v1/galaxy`, { method: 'POST', headers: { Origin: first.origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })
  first.stop()
  const cache = path.join(first.dataDir, 'cache'), idsFile = fs.readdirSync(cache).find((f) => /^galaxy-v\d+-.*\.ids\.json$/.test(f))!
  const [, version, snapshotId] = /^galaxy-(v\d+)-(.*)\.ids\.json$/.exec(idsFile)!
  const { generateGalaxy } = await import(path.join(ROOT, 'bench/observatory/gen-galaxy.mjs'))
  const syn = generateGalaxy({ nodes: n, seed: 1, snapshotId, ids: JSON.parse(fs.readFileSync(path.join(cache, idsFile), 'utf8')) })
  fs.writeFileSync(path.join(cache, idsFile), JSON.stringify(syn.ids))
  fs.writeFileSync(path.join(cache, `galaxy-${version}-${snapshotId}.bin.gz`), syn.gz)
  return serveView(first.dataDir)
}

test.describe('FR1452 the Galaxy payload is parsed off the page', () => {
  let small: Awaited<ReturnType<typeof startView>>
  test.beforeAll(async () => { small = await startView() })
  test.afterAll(() => small?.stop())

  test('FR1452 in a worker, which hands the page its typed arrays', async ({ page }) => {
    const workers: string[] = []
    page.on('worker', (w) => workers.push(w.url()))
    await page.goto(small.launchUrl)
    await expect(page.getByTestId('conclusion')).toContainText('10 symbols in 4 areas', { timeout: 60000 })
    expect(workers.filter((u) => /\/assets\/galaxyWorker-[\w-]+\.js$/.test(u))).toHaveLength(1)
  })

  test('#424 the first view fetches the area level, and each area\'s symbols only when something needs them', async ({ page }) => {
    const again = await serveView(small.dataDir), urls: string[] = []
    page.on('response', (r) => { const u = new URL(r.url()).pathname; if (/^\/api\/v1\/galaxy\/v\d+\/snap_\w+(\/\d+)?$/.test(u)) urls.push(u) })
    await page.goto(again.launchUrl)
    await expect(page.getByTestId('conclusion')).toContainText('10 symbols in 4 areas', { timeout: 60000 })
    await page.locator('.terrain[data-ready]').waitFor({ timeout: 60000 })
    // The area level comes first, and is far under 50 KB; the areas big enough on screen to name their files follow, never the ghost area that holds none.
    expect(urls[0]).toMatch(/snap_\w+$/)
    await expect.poll(() => urls.length).toBe(5)
    expect((await (await page.request.get(new URL(urls[0]!, again.origin).href, { headers: { Accept: 'application/vnd.proofmesh.terrain' } })).body()).length).toBeLessThan(50 * 1024)
    // A search needs every name, so the areas not yet read are asked for, once each.
    await page.getByLabel('Search').fill('invoice')
    await expect(page.getByTestId('conclusion')).toContainText('matching symbol', { timeout: 30000 })
    await expect.poll(() => urls.length).toBe(6)
    expect(new Set(urls).size).toBe(urls.length)
    again.stop()
  })

  test('#423 the first view draws the area level without the map renderer (cosmos.gl), which loads on the first gesture and takes over without moving anything', async ({ page }) => {
    const again = await serveView(small.dataDir), scripts: string[] = []
    try {
      page.on('request', (r) => { if (r.resourceType() === 'script') scripts.push(new URL(r.url()).pathname) })
      await page.goto(again.launchUrl)
      await page.locator('.terrain[data-ready]').waitFor({ timeout: 60000 })
      const labels = () => page.locator('.terrain-label.area').evaluateAll((ls) => ls.map((l) => [l.getAttribute('title'), parseFloat((l as HTMLElement).style.left), parseFloat((l as HTMLElement).style.top)] as const))
      const before = await labels()
      expect(before.length).toBeGreaterThan(2)
      // Nothing of the renderer has been asked for, and the area cells are drawn: the canvas holds painted pixels.
      expect(scripts.filter((u) => /\/(cosmos|webgl-device|sigma|graphology|edge-data-texture)/.test(u))).toEqual([])
      expect(await page.locator('.terrain-lite').evaluate((c: HTMLCanvasElement) => c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.some((v) => v > 0))).toBe(true)
      await page.getByRole('button', { name: 'Fit everything' }).click()
      await expect.poll(() => scripts.some((u) => /\/cosmos-/.test(u))).toBe(true)
      await page.locator('.terrain[data-ready]').waitFor({ timeout: 60000 })
      // cosmos.gl draws the symbols and bundles on its own canvas, over the cells.
      await expect(page.locator('.terrain-canvas canvas')).toHaveCount(1)
      // The renderer fits the map as the first view did: every area's label is where it was.
      await expect.poll(async () => (await labels()).every(([title, left, top], i) => title === before[i]![0] && Math.abs(left - before[i]![1]) < 1.5 && Math.abs(top - before[i]![2]) < 1.5)).toBe(true)
    } finally { again.stop() }
  })

  test('FR1451 the first screen fetches the Terrain view\'s code and not the graph renderer of the other views', async ({ page }) => {
    const again = await serveView(small.dataDir)
    try {
      const scripts: string[] = []
      page.on('request', (r) => { if (r.resourceType() === 'script') scripts.push(new URL(r.url()).pathname) })
      await page.goto(again.launchUrl)
      await page.locator('.terrain[data-ready]').waitFor({ timeout: 60000 })
      expect(scripts.filter((u) => /^\/assets\/Terrain-/.test(u))).toHaveLength(1)
      expect(scripts.filter((u) => /^\/assets\/GraphView-/.test(u))).toEqual([])
    } finally { again.stop() }
  })

  test('FR1161 first draw waits for the visible Terrain even when the footer has already loaded', async ({ page }) => {
    const again = await serveView(small.dataDir)
    const { observePage } = await import(path.join(ROOT, 'bench/observatory/lib.mjs'))
    const gate = Promise.withResolvers<void>()
    const marks = () => page.evaluate(() => (window as unknown as { __obs: { marks: { first_draw?: number; settled?: number } } }).__obs.marks)
    try {
      await page.addInitScript(observePage, 0)
      await page.route('**/assets/Terrain-*.js', async (route) => { await gate.promise; await route.continue() })
      await page.goto(again.launchUrl, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('conclusion')).toContainText('10 symbols in 4 areas')
      expect(await marks()).toEqual({})
      await page.getByRole('tab', { name: 'Diff' }).click()
      gate.resolve()
      await page.locator('.terrain[data-ready]').waitFor({ state: 'attached' })
      expect(await marks()).toEqual({})
      const release = await page.evaluate(() => performance.now())
      await page.getByRole('tab', { name: 'Terrain' }).click()
      await expect.poll(async () => (await marks()).settled).toBeGreaterThanOrEqual(release)
      const drawn = await marks()
      expect(drawn.first_draw).toBeGreaterThanOrEqual(release)
      expect(drawn.first_draw).toBeLessThanOrEqual(drawn.settled!)
    } finally { gate.resolve(); again.stop() }
  })

  test('FR1452 a browser without Web Workers parses it on the page, in slices, and search still works', async ({ page }) => {
    const again = await serveView(small.dataDir)
    try {
      await page.addInitScript(() => { delete (window as { Worker?: unknown }).Worker })
      await page.goto(again.launchUrl)
      const conclusion = page.getByTestId('conclusion')
      await expect(conclusion).toContainText('10 symbols in 4 areas', { timeout: 60000 })
      await page.getByLabel('Search').fill('format')
      await expect(conclusion).toHaveText('“format”: showing the 2 matching symbols; click one to explore it.')
    } finally { again.stop() }
  })
})

test.describe('FR1454 virtual tables', () => {
let view: Awaited<ReturnType<typeof serveView>>
test.beforeAll(async () => { view = await syntheticView(61000) })
test.afterAll(() => view?.stop())

test('FR1454 a table of over 50,000 symbols scrolls end to end with every row reachable, a few hundred in the page and no frame dropped', async ({ page }) => {
  test.setTimeout(180000)
  await page.goto(view.launchUrl)
  await expect(page.getByTestId('conclusion')).toContainText('61,000 symbols in', { timeout: 120000 })
  await page.getByLabel('Search').fill('er')
  await page.getByRole('button', { name: 'Table', exact: true }).click()
  const table = page.getByRole('table', { name: /symbols matching “er”/i })
  // The count stays visible (FR058), and nothing says the list was cut.
  // The search waits for every area's names, links with them, so the count is read once they are in.
  const counted = async () => Number(((await table.locator('caption').textContent()) ?? '').replace(/[^\d]/g, ''))
  await expect.poll(counted, { timeout: 60000 }).toBeGreaterThanOrEqual(50000)
  const count = await counted()
  await expect(page.getByText(/first 200/)).toHaveCount(0)
  const nodes = () => page.evaluate(() => document.querySelectorAll('*').length)
  expect(await nodes()).toBeLessThanOrEqual(3000)

  // Scrolling the whole table, a wheel turn a frame: every frame interval is timed while it moves.
  const box = (await table.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + 40)
  const frames = page.evaluate(() => new Promise<number[]>((resolve) => {
    const ts: number[] = [], end = performance.now() + 3000
    const tick = (t: number) => { ts.push(t); if (t < end) requestAnimationFrame(tick); else resolve(ts.slice(1).map((x, i) => x - ts[i]!)) }
    requestAnimationFrame(tick)
  }))
  for (let k = 0; k < 60; k++) await page.mouse.wheel(0, 2000)
  const intervals = (await frames).sort((a, b) => a - b)
  const p95 = intervals[Math.floor(intervals.length * 0.95)]!
  console.log(`table scroll: ${intervals.length} frames, p95 ${p95.toFixed(1)} ms, max ${intervals.at(-1)!.toFixed(1)} ms`)
  // At 60 Hz a frame is 16.7 ms, and vsync jitters it by a few tenths; a dropped frame is 33 ms.
  expect(p95).toBeLessThan(16.7 * 1.5)
  expect(await nodes()).toBeLessThanOrEqual(3000)

  // The last row is reachable: scrolled to the end, the table shows the last match.
  await table.evaluate((t) => { const s = t.closest('.virtual')!; s.scrollTop = s.scrollHeight })
  await expect(table.locator('tbody tr:not(.spacer)').last()).toHaveAttribute('aria-rowindex', String(count + 1))
  expect(await nodes()).toBeLessThanOrEqual(3000)
})
})
