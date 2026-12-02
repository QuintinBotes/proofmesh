import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { CLI, ROOT, serveView } from './view'

// #523: with several repositories registered and no workspace, the Observatory asks which to open instead of showing an empty Ecosystem.
test('#523 FR8007 several registered repositories open a picker, without a refused request, and picking one opens its Terrain', async ({ browser }) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-e2e-'))
  const run = (...args: string[]) => { const r = spawnSync(process.execPath, [CLI, '--data-dir', dataDir, ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${args.join(' ')}: ${r.stderr}`) }
  run('init')
  for (const fixture of ['ts-invoicing', 'ghost-labels']) { const repo = path.join(ROOT, 'fixtures', fixture, 'repo'); run('repo', 'add', repo); run('index', repo) }
  const view = await serveView(dataDir)
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    const failed: string[] = []
    page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`) })
    await page.goto(view.launchUrl)
    const picker = page.getByRole('region', { name: 'Choose a repository' })
    await expect(picker.getByRole('button')).toHaveCount(2, { timeout: 60000 })
    await expect(page.getByText('No workspaces')).toHaveCount(0)
    // #746: while the list is the page, nothing offers what only a map has: no Graph/Table toggle, no Terrain help, no controls column, on a laptop or a phone.
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size)
      await expect(page.getByRole('group', { name: 'View' })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Graph', exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Table', exact: true })).toHaveCount(0)
      await expect(page.getByText('Each cluster is an area')).toHaveCount(0)
      await expect(page.getByRole('region', { name: 'Legend' })).toHaveCount(0)
      await expect(page.getByRole('complementary', { name: 'Controls' })).toBeHidden()
      await expect(page.getByRole('button', { name: 'Controls', exact: true })).toBeHidden()
      // The list has the room the empty column left.
      expect((await picker.boundingBox())!.x).toBeLessThan(size.width / 2)
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await picker.getByRole('button').first().click()
    await expect(page.getByTestId('conclusion')).toContainText(/\d+ symbols? in \d+ areas?/, { timeout: 60000 })
    await expect(picker).toHaveCount(0)
    expect(failed).toEqual([])
  } finally {
    await context.close()
    view.stop()
  }
})
