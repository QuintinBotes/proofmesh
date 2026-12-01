import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { startView } from './view'

// #516: areas that share a last directory are named by the shortest path that tells them apart.
test('#516 the Terrain names app/models and spec/models apart, not both "models"', async ({ browser }) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-labels-'))
  for (const dir of ['app/models', 'spec/models', 'app/controllers']) {
    for (let f = 0; f < 4; f++) {
      fs.mkdirSync(path.join(repo, dir, `d${f}`), { recursive: true })
      for (const sub of ['', `d${f}/`]) fs.writeFileSync(path.join(repo, dir, `${sub}f${f}.ts`), Array.from({ length: 6 }, (_, k) => `export function ${dir.replace(/\W/g, '')}${f}${sub ? 's' : 'r'}${k}() { return ${k} }`).join('\n'))
    }
  }
  spawnSync('git', ['init', '-q'], { cwd: repo })
  const view = await startView(repo)
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  try {
    const page = await context.newPage()
    await page.goto(view.launchUrl)
    await page.locator('.terrain[data-ready]').waitFor({ timeout: 60000 })
    const labels = await page.locator('.terrain-label.area').allInnerTexts()
    const names = labels.map((l) => l.replace(/\s+[\d,]+$/, ''))
    expect(names).toContain('app/models')
    expect(names).toContain('spec/models')
    expect(names).not.toContain('models')
    expect(new Set(names).size).toBe(names.length)
  } finally {
    await context.close()
    view.stop()
  }
})
