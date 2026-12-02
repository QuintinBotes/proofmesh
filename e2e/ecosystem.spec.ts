import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { answered, ROOT, startView } from './view'

// The overview comes from a recorded get_ecosystem envelope (the link file is another worker's); member A is the real indexed repository.
const RECORDED = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'apps', 'observatory', 'test', 'fixtures', 'ecosystem.json'), 'utf8'))
const A = 'repo_aaaaaaaaaaaaaaaaaaaaaaaa', B = 'repo_bbbbbbbbbbbbbbbbbbbbbbbb'

// Each test opens its own view: a launch link works once.
let view: Awaited<ReturnType<typeof startView>>
test.beforeEach(async () => { view = await startView() })
test.afterEach(() => view?.stop())

async function serve(page: Page, realRepo: string) {
  const body = JSON.stringify(RECORDED).replaceAll(A, realRepo)
  await page.route('**/api/workspaces', (route) => route.fulfill({ json: { workspaces: [{ name: 'shop', linked: true, members: [{ repository_id: realRepo, name: 'storefront' }, { repository_id: B, name: 'orders-api' }] }] } }))
  await page.route('**/api/v1/tools/get_ecosystem', (route) => route.fulfill({ contentType: 'application/json', body }))
}

test('A11 the ecosystem overview draws a workspace, shows a selected repository\'s evidence, and drilling down loads only it, with browser history', async ({ page }) => {
  await page.goto(view.launchUrl)
  await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
  const status = await (await page.request.post(`${view.origin}/api/v1/tools/workspace_status`, { headers: { Origin: view.origin }, data: {} })).json()
  const realRepo = status.snapshot.repository_id as string
  await serve(page, realRepo)
  const posted: Array<{ url: string; body: Record<string, unknown> }> = []
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/v1/')) posted.push({ url: r.url(), body: r.postDataJSON() ?? {} }) })

  await page.getByRole('tab', { name: 'Ecosystem' }).click()
  await expect(page.getByText('Pick a workspace')).toBeVisible()
  await answered(page, () => page.locator('#workspace').selectOption('shop'))
  await expect(page.getByTestId('conclusion')).toHaveText('shop: 3 repositories, 2 linked pairs, 2 unresolved boundaries; 1 linked from a snapshot that is no longer current. Click a repository to see its links and open only it.')
  expect(posted.filter((p) => p.url.endsWith('/get_ecosystem')).map((p) => p.body)).toEqual([{ workspace: 'shop' }])

  await page.getByRole('button', { name: 'Table', exact: true }).click()
  const repos = page.getByRole('table', { name: 'Repositories of shop' })
  await expect(repos.locator('tbody tr td:first-child')).toHaveText(['contracts', 'orders-api', 'storefront'])
  await expect(repos.locator('tbody tr').first()).toHaveAttribute('data-current', 'false')
  await expect(repos.locator('tbody tr').first()).toContainText('a newer snapshot exists')
  const links = page.getByRole('table', { name: 'Links between repositories' })
  // A11 names no row order, and pairs() orders by repository id, which hashes the clone's path: compare the rows as a set.
  await expect.poll(async () => (await links.locator('tbody tr').allTextContents()).sort()).toEqual(['orders-apicontractsdepends on packages of020.9', 'storefrontorders-apicalls endpoints of; sends messages to410.6–1'])
  await expect(page.getByRole('list', { name: 'Unresolved boundaries' })).toContainText('storefront: 2 calls_endpoint matched nothing in the workspace, such as Storefront.Clients.IInventoryApi.GetStock (no_match)')

  // Evidence on selection: the member with the most partners is selected first; choosing another shows its links and samples.
  const panel = page.getByRole('complementary', { name: 'Repository evidence' })
  await expect(panel.getByRole('heading')).toHaveText('orders-api')
  await repos.getByRole('button', { name: 'storefront' }).click()
  await expect(panel.getByRole('heading')).toHaveText('storefront')
  await expect(panel.getByRole('list', { name: 'Links of storefront' })).toContainText('to orders-api')
  await expect(panel.getByRole('list', { name: 'Links of storefront' })).toContainText('Storefront.Clients.IOrdersApi.GetOrder')
  await expect(panel.getByRole('list', { name: 'Links of storefront' })).toContainText('2 calls_endpoint matched nothing')
  await expect(panel).toContainText('orders-api: linked from it; contracts: linked through others')
  await expect(panel.getByRole('button', { name: 'Open only storefront' })).toBeVisible()

  // Keyboard only: Tab reaches the first Open button and Enter drills down.
  const open = repos.getByRole('button', { name: 'Open' }).nth(2)
  await open.focus()
  await expect(open).toBeFocused()
  const before = posted.length
  await answered(page, () => page.keyboard.press('Enter'))
  await expect(page.getByRole('tab', { name: 'Terrain' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('status')).toContainText('Showing one repository of workspace shop')
  await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
  const after = posted.slice(before)
  expect(after.length).toBeGreaterThan(0)
  for (const p of after) expect(p.body.repository_id, p.url).toBe(realRepo)
  expect(JSON.stringify(after)).not.toContain(B)
  // Browser history: Back returns to the overview without refetching it, Forward drills in again.
  await page.goBack()
  await expect(page.getByRole('tab', { name: 'Ecosystem' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('conclusion')).toContainText('shop: 3 repositories')
  await page.goForward()
  await expect(page.getByRole('status')).toContainText('Showing one repository of workspace shop')
  await page.getByRole('button', { name: 'Back to the ecosystem' }).click()
  await expect(page.getByRole('tab', { name: 'Ecosystem' })).toHaveAttribute('aria-selected', 'true')
  expect(posted.filter((p) => p.url.endsWith('/get_ecosystem'))).toHaveLength(1)
})

test('A11 a link naming a workspace and one of its repositories opens drilled into that repository, with the overview behind Back', async ({ page }) => {
  // The launch link works once, so the repository id comes from the CLI and the link's one use is the deep link.
  const realRepo = spawnSync(process.execPath, [path.join(ROOT, 'packages', 'proofmesh', 'bin', 'proofmesh.mjs'), '--data-dir', view.dataDir, 'repo', 'list'], { encoding: 'utf8' }).stdout.split('  ')[0]!
  await serve(page, realRepo)
  const u = new URL(view.launchUrl)
  await page.goto(`${u.origin}/?workspace=shop&repository=${realRepo}${u.hash}`)
  await expect(page.getByRole('status')).toContainText('Showing one repository of workspace shop', { timeout: 60000 })
  await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
  await page.getByRole('button', { name: 'Back to the ecosystem' }).click()
  await expect(page.getByTestId('conclusion')).toContainText('shop: 3 repositories')
})

test('NFR012 the ecosystem view and its table pass axe with no serious violation', async ({ page }) => {
  await page.goto(view.launchUrl)
  await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
  await serve(page, 'repo_aaaaaaaaaaaaaaaaaaaaaaaa')
  await page.getByRole('tab', { name: 'Ecosystem' }).click()
  await answered(page, () => page.locator('#workspace').selectOption('shop'))
  const serious = async (where: string) => (await new AxeBuilder({ page }).analyze()).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${where}: ${v.id}`)
  const found = await serious('graph')
  await page.getByRole('button', { name: 'Table', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Repositories of shop' })).toBeVisible()
  found.push(...await serious('table'))
  expect(found).toEqual([])
})

const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }]
const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

// Two repositories, none linked, each with boundaries of two kinds: the shape that put "fastapi · 10,669" on "5 unresolved · calls_endpoint" (#742).
const crowded = (name: string, id: string, symbols: number) => ({ repository_id: id, name, snapshot_id: `snap_${id.slice(5)}`, current: true, symbols, files_indexed: 100, endpoints: 0, channels: 0, projects: 0 })
const LONG = 'tests/test_tutorial/test_additional_responses/test_tutorial001:test_path_operation_not_found_with_a_name_that_has_no_break_in_it'
const CROWDED = {
  ...RECORDED, data: {
    workspace: { ...RECORDED.data.workspace, name: 'crowd' }, links: [],
    members: [crowded('fastapi', A, 10669), crowded('zod', B, 8398)],
    boundaries: [[A, 'calls_endpoint', 749], [A, 'depends_on_package', 98], [B, 'calls_endpoint', 5], [B, 'depends_on_package', 63]].map(([id, type, count]) => ({ repository_id: id, type, count, sample: [{ link_id: `lnk_${type}`, source: LONG, reason: 'no_match' }] })),
  },
}

for (const viewport of VIEWPORTS) {
  test(`FR8000 FR8001 at ${viewport.width}x${viewport.height} no two labels of the ecosystem graph overlap, and the repository panel shows every line`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.route('**/api/workspaces', (route) => route.fulfill({ json: { workspaces: [{ name: 'crowd', linked: true, members: [{ repository_id: A, name: 'fastapi' }, { repository_id: B, name: 'zod' }] }] } }))
    await page.route('**/api/v1/tools/get_ecosystem', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(CROWDED) }))
    await page.goto(view.launchUrl)
    await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
    await page.getByRole('tab', { name: 'Ecosystem' }).click()
    if (viewport.width < 900) await expect(page.locator('#workspace')).toBeVisible()
    await answered(page, () => page.locator('#workspace').selectOption('crowd'))
    if (viewport.width < 900) await page.getByRole('button', { name: 'Close controls' }).click()
    // Two repositories and four boundaries: six labels, each drawn as a box of its own.
    const labels = page.locator('.graph-label')
    await expect(labels).toHaveCount(6)
    await page.waitForTimeout(600)
    const boxes = await labels.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent, x: r.x, y: r.y, width: r.width, height: r.height, clipped: el.scrollWidth > el.clientWidth } }))
    const wrap = (await page.locator('.graph-wrap').boundingBox())!
    const controls = (await page.locator('.canvas-controls').boundingBox())!
    for (const [i, a] of boxes.entries()) {
      expect(a.clipped, `${a.text} is cut`).toBe(false)
      expect(a.x >= wrap.x - 1 && a.y >= wrap.y - 1 && a.x + a.width <= wrap.x + wrap.width + 1 && a.y + a.height <= wrap.y + wrap.height + 1, `${a.text} is inside the picture`).toBe(true)
      expect(overlaps(a, controls), `${a.text} is under the zoom buttons`).toBe(false)
      for (const b of boxes.slice(i + 1)) expect(overlaps(a, b), `${a.text} over ${b.text}`).toBe(false)
    }
    // The panel names the selected repository's samples, a path with no break in it among them: wrapped, so nothing is cut at its edge.
    const panel = page.getByRole('complementary', { name: 'Repository evidence' })
    await expect(panel).toContainText(LONG)
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  })
}

test('FR8008 a data directory with no workspace says so in the select and beside it, whole', async ({ page }) => {
  await page.route('**/api/workspaces', (route) => route.fulfill({ json: { workspaces: [] } }))
  await page.goto(view.launchUrl)
  await page.getByRole('tab', { name: 'Ecosystem' }).click()
  const select = page.locator('#workspace')
  await expect(select).toHaveValue('')
  await expect(select.locator('option:checked')).toHaveText('No workspaces yet')
  await expect(page.getByRole('note').filter({ hasText: 'proofmesh workspace add' })).toBeVisible()
  // The selected text fits the select, arrow and padding included.
  expect(await select.evaluate((el: HTMLSelectElement) => { const s = getComputedStyle(el), c = document.createElement('canvas').getContext('2d')!; c.font = `${s.fontSize} ${s.fontFamily}`; return el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) - 24 - c.measureText(el.selectedOptions[0]!.text).width })).toBeGreaterThan(0)
})

test('FR8009 a workspace that has not been linked says how to link it, once, and asks the server for nothing', async ({ page }) => {
  const requests: string[] = [], failed: string[] = [], consoleErrors: string[] = []
  await page.route('**/api/workspaces', (route) => route.fulfill({ json: { workspaces: [{ name: 'draft', linked: false, members: [{ repository_id: A, name: 'fastapi' }, { repository_id: B, name: 'zod' }] }] } }))
  await page.route('**/api/v1/tools/get_ecosystem', (route) => { requests.push(route.request().url()); return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SNAPSHOT_UNAVAILABLE', message: 'no link file for workspace draft' } }) }) })
  page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`) })
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  await page.goto(view.launchUrl)
  await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
  await page.getByRole('tab', { name: 'Ecosystem' }).click()
  await expect(page.getByText('Pick a workspace')).toBeVisible()
  await expect(page.locator('#workspace option').nth(1)).toHaveText('draft (2, not linked)')
  await answered(page, () => page.locator('#workspace').selectOption('draft'))
  // One state: the instruction to link replaces the instruction to pick, and there is no error bar.
  await expect(page.getByRole('status').filter({ hasText: 'Workspace draft has not been linked yet' })).toContainText('proofmesh workspace link draft')
  await expect(page.getByText('Pick a workspace')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(requests).toEqual([])
  expect(failed).toEqual([])
  expect(consoleErrors).toEqual([])
})
