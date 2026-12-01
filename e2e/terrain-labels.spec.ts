import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { startView } from './view'

// #517: area labels never overlap one another, and ghost cells can be told apart by their labels.
test('#517 area labels do not overlap, and ghost cells with a shared prefix show different labels', async ({ browser }) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-overlap-'))
  const w = (p: string, s: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), s) }
  const areas = ['Ordering.Infrastructure', 'WebhookClient', 'OrderProcessor', 'EventBus', 'Catalog.API', 'Ordering.FunctionalTests', 'Basket.UnitTests', 'Basket.API']
  areas.forEach((a, i) => {
    for (let f = 0; f < 2 + (i % 4) * 3; f++) w(`${a}/f${f}.ts`, Array.from({ length: 6 }, (_, k) => `export function f${i}_${f}_${k}() { return ${k} }`).join('\n'))
  })
  for (let i = 0; i < 12; i++) w(`.github/workflows${i}/ci.yml`, 'a: 1\n')
  spawnSync('git', ['init', '-q'], { cwd: repo })
  const view = await startView(repo)
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  try {
    const page = await context.newPage()
    await page.goto(view.launchUrl)
    await page.locator('.terrain[data-ready]').waitFor({ timeout: 60000 })
    await expect(page.locator('.terrain-label.area').first()).toBeVisible()
    const overlapping = () => page.evaluate(() => {
      const boxes = [...document.querySelectorAll('.terrain-label.area')].map((e) => ({ name: e.textContent!, ...e.getBoundingClientRect().toJSON() }))
      return boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom).map((b) => `${a.name} / ${b.name}`))
    })
    await expect.poll(overlapping).toEqual([])
    for (let i = 0; i < 4; i++) {
      await page.getByRole('button', { name: 'Zoom in' }).click()
      await page.waitForTimeout(500)
      await expect.poll(overlapping, `after ${i + 1} zooms`).toEqual([])
    }
    await page.getByRole('button', { name: 'Fit everything' }).click()
    await page.waitForTimeout(600)
    const ghosts = await page.locator('.terrain-fog.empty .fog-label').evaluateAll((els) => els.map((e) => ({ text: e.textContent!, whole: e.scrollWidth <= e.clientWidth + 1 && e.scrollHeight <= e.clientHeight + 1 })))
    expect(ghosts.length).toBeGreaterThan(2)
    // No label is cut off with an ellipsis, so each ends in what tells it apart.
    expect(ghosts.filter((g) => !g.whole).map((g) => g.text)).toEqual([])
    expect(await page.locator('.terrain-fog.empty .fog-label').evaluateAll((els) => els.map((e) => getComputedStyle(e).textOverflow))).not.toContain('ellipsis')
  } finally {
    await context.close()
    view.stop()
  }
})
