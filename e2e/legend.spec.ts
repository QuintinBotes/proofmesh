import { expect, test } from '@playwright/test'
import { startView } from './view'

let view: Awaited<ReturnType<typeof startView>>
test.beforeAll(async () => { view = await startView() })
test.afterAll(() => view?.stop())

test('FR068 FR057 FR1224 every graph view says what position means and that only lines are relationships, and shows the analysis mode in words', async ({ page }) => {
  await page.goto(view.launchUrl)
  await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
  const legend = page.getByRole('region', { name: 'Legend' })
  // The Terrain's positions come from a force layout clustered by area, so its legend says what nearness now means, and that only drawn lines are evidence (SC-003).
  await expect(legend).toContainText('Position shows clustering: symbols sit with their area, and the relationships between symbols pull linked code together, so nearness hints at a relationship. Only drawn lines are evidence of one.')
  await expect(legend).not.toContainText('Position carries no meaning')
  // Story 2: the legend says in words which stroke is which basis (FR1406).
  await expect(legend).toContainText('solid is observed, dashed is inferred')
  await expect(page.locator('.crumbs')).toContainText('no execution')
  // A path is traced inside Explore's lens (FR1300); trace.spec.ts checks the legend beside it.
  for (const tab of ['Explore', 'Ecosystem']) {
    await page.getByRole('tab', { name: tab }).click()
    await expect(legend, tab).toContainText('Position carries no meaning; only drawn lines are relationships.')
    await expect(page.locator('.crumbs'), tab).toContainText('no execution')
  }
  // Claims and Diff are tables, not drawings: there is no position to disclaim.
  for (const tab of ['Claims', 'Diff']) {
    await page.getByRole('tab', { name: tab }).click()
    await expect(legend, tab).not.toContainText('Position carries no meaning')
  }
})
