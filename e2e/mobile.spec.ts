import fs from 'node:fs'
import { devices, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { startView } from './view'

// #565: the Observatory on a phone and a tablet. Chromium stands in for each device (viewport, pixel ratio, touch, user agent), as the
// suite's other tests do; screenshots of every step go to PROOFMESH_SHOTS (default e2e/test-results/mobile) to be looked at.
const SHOTS = process.env.PROOFMESH_SHOTS ?? 'test-results/mobile'
const PROFILES = ['iPhone 14', 'iPad (gen 7)'] as const

for (const name of PROFILES) {
  test.describe(name, () => {
    test.describe.configure({ mode: 'serial' })
    let view: Awaited<ReturnType<typeof startView>>
    let context: BrowserContext
    let page: Page
    const errors: string[] = []
    const shot = async (step: string) => { await page.waitForTimeout(450); await page.screenshot({ path: `${SHOTS}/${name.replace(/\W+/g, '-').replace(/-$/, '').toLowerCase()}-${step}.png` }) }
    // Nothing may scroll the page sideways, and nothing may poke out past the right edge of the screen.
    const fitsWidth = async () => {
      const over = await page.evaluate(() => {
        const w = document.documentElement.clientWidth
        const wide = [...document.querySelectorAll<HTMLElement>('body *')].filter((el) => {
          const r = el.getBoundingClientRect()
          if (!r.width || getComputedStyle(el).visibility === 'hidden') return false
          // A box inside a scroller of its own may be wider than the screen: that scroller scrolls it.
          for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (/(auto|scroll|hidden)/.test(getComputedStyle(p).overflowX) && p.getBoundingClientRect().right <= w + 1) return false
          return r.right > w + 1 && r.left < w
        }).map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
        return { scroll: document.documentElement.scrollWidth - w, wide: wide.slice(0, 5) }
      })
      expect(over).toEqual({ scroll: 0, wide: [] })
    }
    // Every control a finger has to hit is at least 44 px each way.
    const targets = async (scope = 'body') => {
      const small = await page.locator(scope).evaluate((root) => [...root.querySelectorAll<HTMLElement>('button, [role=tab], select, input:not([type=hidden]), summary, [role=option], .lens-row')].filter((el) => {
        const r = el.getBoundingClientRect(), s = getComputedStyle(el)
        return r.width > 0 && s.visibility !== 'hidden' && (r.height < 43.5 || r.width < 43.5) && !el.closest('[hidden]') && !(el instanceof HTMLInputElement && el.type === 'checkbox')
      }).map((el) => `${el.tagName.toLowerCase()} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 24)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`))
      expect(small).toEqual([])
    }

    test.beforeAll(async ({ browser }) => {
      fs.mkdirSync(SHOTS, { recursive: true })
      view = await startView()
      const { defaultBrowserType: _ignored, ...device } = devices[name]
      context = await browser.newContext(device)
      page = await context.newPage()
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(view.launchUrl)
    })
    test.afterAll(async () => { await context?.close(); view?.stop() })

    test('open: the header, the search and the view bar fit the screen, and the sidebar is a sheet', async () => {
      await expect(page.getByRole('tab', { name: 'Terrain' })).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByTestId('conclusion')).toContainText('10 symbols in 4 areas', { timeout: 60000 })
      await page.locator('.terrain[data-ready]').waitFor()
      await expect(page.getByLabel('Search', { exact: true })).toBeVisible()
      await expect(page.getByRole('complementary', { name: 'Controls' })).toBeHidden()
      // The views are a bar along the bottom edge, all five reachable.
      for (const t of ['Terrain', 'Explore', 'Claims', 'Diff', 'Ecosystem']) await expect(page.getByRole('tab', { name: t })).toBeVisible()
      await shot('1-open')
      await fitsWidth()
      await targets()
      await page.getByRole('button', { name: 'Controls', exact: true }).click()
      await expect(page.getByRole('complementary', { name: 'Controls' })).toBeVisible()
      await expect(page.getByRole('region', { name: 'Areas' })).toContainText('packages/api')
      await page.waitForTimeout(400)
      await shot('2-controls-sheet')
      await targets('.left')
      await page.getByRole('button', { name: 'Close controls' }).click()
      await expect(page.getByRole('complementary', { name: 'Controls' })).toBeHidden()
    })

    test('search: the box filters the Terrain and the chip says how many match', async () => {
      await page.getByLabel('Search', { exact: true }).fill('format')
      await expect(page.getByRole('status').filter({ hasText: 'of 10 symbols' })).toContainText('“format”: 2 of 10 symbols')
      await expect(page.getByTestId('conclusion')).toContainText('showing the 2 matching symbols')
      await page.waitForTimeout(500)
      await shot('3-search')
      await fitsWidth()
      await page.getByRole('button', { name: 'Clear filter' }).click()
      await expect(page.getByLabel('Search', { exact: true })).toHaveValue('')
    })

    test('zoom an area: a tap in the list zooms to it and closes the sheet; the zoom buttons zoom', async () => {
      await page.getByRole('button', { name: 'Controls', exact: true }).click()
      await page.getByRole('region', { name: 'Areas' }).getByRole('button').filter({ hasText: 'packages/api' }).click()
      await expect(page.getByRole('complementary', { name: 'Controls' })).toBeHidden()
      await expect(page.locator('.terrain-canvas canvas')).toHaveCount(1)
      // Zoomed in, the area's symbols are named.
      await expect(page.locator('.terrain-label.symbol, .terrain-label.group').first()).toBeVisible()
      await page.waitForTimeout(600)
      await shot('4-area-zoomed')
      await page.getByRole('button', { name: 'Fit everything' }).tap()
      await page.waitForTimeout(500)
      await page.getByRole('button', { name: 'Zoom in' }).tap()
      await page.waitForTimeout(400)
      await shot('5-zoom-in')
      await fitsWidth()
    })

    test('touch: a pinch zooms and a long press names what is under the finger', async () => {
      const cdp = await context.newCDPSession(page)
      const box = (await page.locator('.terrain').boundingBox())!
      const cx = box.x + box.width / 2, cy = box.y + box.height / 2
      const touch = (type: string, points: Array<[number, number]>) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
      await page.getByRole('button', { name: 'Fit everything' }).tap()
      await page.waitForTimeout(500)
      const named = page.locator('.terrain-label.symbol, .terrain-label.group')
      const namedBefore = await named.count()
      // Pinch out: two fingers 60 px apart move to 260 px apart.
      await touch('touchStart', [[cx - 30, cy], [cx + 30, cy]])
      for (let i = 1; i <= 10; i++) await touch('touchMove', [[cx - 30 - i * 10, cy], [cx + 30 + i * 10, cy]])
      await touch('touchEnd', [])
      await page.waitForTimeout(600)
      await shot('6-pinch')
      // Zoomed in, more symbols are named than at the fit.
      await expect.poll(() => named.count()).toBeGreaterThan(namedBefore)
      // Long press on an area: a card names it, with a button to zoom there; the lifting finger does not also tap.
      await page.getByRole('button', { name: 'Fit everything' }).tap()
      await page.waitForTimeout(600)
      const label = page.locator('.terrain-label.area').first()
      const lb = (await label.boundingBox())!
      await touch('touchStart', [[lb.x + lb.width / 2, lb.y + lb.height / 2]])
      await page.waitForTimeout(800)
      await touch('touchEnd', [])
      await expect(page.locator('.galaxy-tip.touch-tip')).toBeVisible()
      await shot('7-long-press')
      await page.locator('.terrain').click({ position: { x: 5, y: box.height - 5 } })
      await expect(page.locator('.galaxy-tip.touch-tip')).toBeHidden()
      await fitsWidth()
    })

    test('evidence card: find a symbol, open its relationships, and read a call site in a full-width sheet', async () => {
      await page.getByRole('button', { name: 'Find', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Command palette' })
      await dialog.getByRole('combobox').fill('handleInvoice')
      await shot('8-find')
      await dialog.getByRole('option').filter({ has: page.locator('.dim', { hasText: 'packages/api/src/handler:handleInvoice' }) }).first().tap()
      await expect(page.getByRole('region', { name: 'Focus' })).toContainText('handleInvoice', { timeout: 30000 })
      await page.getByRole('tab', { name: 'Explore' }).waitFor()
      await expect(page.getByRole('tab', { name: 'Explore' })).toHaveAttribute('aria-selected', 'true')
      await shot('9-explore')
      await fitsWidth()
      const row = page.locator('.lens-row').first()
      await row.scrollIntoViewIfNeeded()
      await row.tap()
      const sheet = page.getByRole('complementary', { name: 'Evidence' })
      await expect(sheet).toBeVisible()
      const vw = page.viewportSize()!.width, b = (await sheet.boundingBox())!
      expect(b.x).toBe(0)
      expect(Math.round(b.width)).toBe(vw)
      await expect(page.getByTestId('evidence-text')).not.toBeEmpty()
      await shot('10-evidence')
      await targets('[aria-label="Evidence"]')
      await fitsWidth()
      await page.getByRole('button', { name: 'Close evidence' }).tap()
      await expect(sheet).toBeHidden()
    })

    test('table: the Terrain table scrolls inside its own box and the page does not', async () => {
      await page.getByRole('tab', { name: 'Terrain' }).tap()
      await page.getByRole('button', { name: 'Table', exact: true }).tap()
      const table = page.getByRole('table', { name: 'Areas', exact: true })
      await expect(table.locator('tbody tr').first()).toBeVisible()
      await shot('11-table')
      const scroller = await page.locator('.table-view').evaluate((el) => ({ inside: el.scrollWidth > el.clientWidth, overflow: getComputedStyle(el).overflowX }))
      expect(scroller.overflow).toBe('auto')
      expect(scroller.inside).toBe(true)
      await fitsWidth()
      await targets('.table-view')
      await page.getByRole('button', { name: 'Graph', exact: true }).tap()
    })

    test('views: Claims, Diff and Ecosystem fit the screen too', async () => {
      for (const t of ['Claims', 'Diff', 'Ecosystem']) {
        await page.getByRole('tab', { name: t }).tap()
        await expect(page.getByRole('tab', { name: t })).toHaveAttribute('aria-selected', 'true')
        await page.waitForTimeout(400)
        await shot(`12-${t.toLowerCase()}`)
        await fitsWidth()
      }
      // Ecosystem asks for a workspace, which is chosen in the sheet: it opens by itself.
      await expect(page.locator('#workspace')).toBeVisible()
      await page.getByRole('button', { name: 'Close controls' }).tap()
      expect(errors).toEqual([])
    })
  })
}
