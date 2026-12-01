import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { ROOT } from './view'

// #543: a long area name must not push the symbol count of six digits or more past the sidebar's edge, where it is clipped.
test('#543 the Areas list keeps every symbol count inside the sidebar, whatever the length of the name', async ({ page }) => {
  const css = fs.readFileSync(path.join(ROOT, 'apps/observatory/src/styles.css'), 'utf8')
  const li = (name: string, count: string) => `<li><button type="button"><span class="name">${name}</span><span class="count">${count}</span></button></li>`
  await page.setContent(`<style>${css}</style><div class="app"><aside class="left"><section><ul class="legend-areas">${li('packages/some/very/long/area/name/that/goes/on/and/on/forever', '147,323')}${li('b', '66,403')}</ul></section></aside></div>`)
  const left = (await page.locator('.left').boundingBox())!
  for (const c of await page.locator('.legend-areas .count').all()) {
    const box = (await c.boundingBox())!
    expect(box.x + box.width).toBeLessThanOrEqual(left.x + left.width)
  }
})
