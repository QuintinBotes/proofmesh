import { expect, test } from '@playwright/test'
import { startView } from './view'

// #524: a header, a button or a number in the Terrain's tables never breaks inside a word, however narrow the page.
test('#524 the Areas table keeps headers, buttons and numbers whole', async ({ browser }) => {
  const view = await startView()
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 } })
  try {
    const page = await context.newPage()
    await page.goto(view.launchUrl)
    await page.locator('.terrain[data-ready]').waitFor({ timeout: 60000 })
    await page.getByRole('button', { name: 'Table', exact: true }).click()
    const table = page.getByRole('table', { name: 'Areas', exact: true })
    await expect(table.locator('tbody tr').first()).toBeVisible()
    // The line boxes of an element's text: more than one means it wrapped (a header of two words may; a single word or number may not).
    const broken = await page.locator('.table-view table').evaluateAll((tables) => tables.flatMap((t) => [...t.querySelectorAll('th, td, button')].flatMap((el) => {
      const text = (el.textContent ?? '').trim()
      if (!text || el.querySelector('button')) return []
      const range = document.createRange()
      range.selectNodeContents(el)
      const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size
      // Each word on its own line is whole; a word split over two lines puts a fragment on each.
      const words = text.split(/\s+/)
      const wrapped = lines > 1 && words.some((w) => {
        const probe = document.createRange()
        const node = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent!.includes(w))
        if (!node) return false
        const at = node.textContent!.indexOf(w)
        probe.setStart(node, at); probe.setEnd(node, at + w.length)
        return new Set([...probe.getClientRects()].map((r) => Math.round(r.top))).size > 1
      })
      return wrapped ? [text] : []
    })))
    expect(broken).toEqual([])
  } finally {
    await context.close()
    view.stop()
  }
})
