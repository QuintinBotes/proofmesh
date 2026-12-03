import path from 'node:path'
import { expect, test } from '@playwright/test'
import { ROOT, startView } from './view'

let view: Awaited<ReturnType<typeof startView>>
test.beforeAll(async () => { view = await startView() })
test.afterAll(() => view?.stop())

const REPO = path.join(ROOT, 'fixtures', 'ts-invoicing', 'repo')
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

test('FR9700 FR9701 FR9702 FR9703 an evidence row opens in the chosen editor: off by default, set in Settings, a keyboard-reachable named link, no request', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (r) => requests.push(r.url()))
  await page.goto(view.launchUrl)
  await page.locator('.crumbs').waitFor()
  await expect(page.getByTestId('conclusion')).toContainText('symbols in', { timeout: 60000 })
  await page.getByRole('tab', { name: 'Explore' }).click()
  const open = async () => {
    await page.getByRole('region', { name: 'Start exploring' }).getByRole('button').filter({ hasText: 'packages/billing/src/invoice:invoiceTotal' }).click()
    await expect(page.getByTestId('evidence-text')).toContainText('export function invoiceTotal')
  }
  await open()
  // Off by default: no action beside the file fact.
  await expect(page.getByRole('link', { name: /in editor$/ })).toHaveCount(0)

  await page.locator('summary[aria-label="Settings"]').click()
  await page.getByLabel('Open in editor').selectOption('vscode')
  const link = page.getByRole('complementary', { name: 'Evidence' }).getByRole('link', { name: /^Open packages\/billing\/src\/invoice\.ts:\d+ in editor$/ })
  await expect(link).toHaveCount(1)
  const href = (await link.getAttribute('href'))!
  expect(href).toMatch(new RegExp(`^vscode://file${escaped(REPO)}/packages/billing/src/invoice\\.ts:\\d+$`))
  // Reached by keyboard, and nothing was asked of the network for it.
  await link.focus()
  await expect(link).toBeFocused()
  expect(requests.filter((u) => u.startsWith('vscode:'))).toEqual([])

  // The choice is kept in this browser; JetBrains has its own shape; turning it off removes the action.
  await page.reload()
  await page.locator('.crumbs').waitFor()
  await page.locator('summary[aria-label="Settings"]').click()
  await expect(page.getByLabel('Open in editor')).toHaveValue('vscode')
  await page.getByLabel('Open in editor').selectOption('idea')
  // The reload keeps the open symbol in the address, so its evidence is there again.
  await expect(page.getByTestId('evidence-text')).toContainText('export function invoiceTotal')
  expect(await page.getByRole('link', { name: /in editor$/ }).getAttribute('href')).toMatch(/^idea:\/\/open\?file=.*invoice\.ts&line=\d+$/)
  await page.getByLabel('Open in editor').selectOption('')
  await expect(page.getByRole('link', { name: /in editor$/ })).toHaveCount(0)
})
