import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const app = path.resolve(import.meta.dirname, '..')

describe('FR1408 #445 two WebGL stacks ship in the Observatory, each in a chunk of its own: sigma for Explore, cosmos.gl for the Terrain', () => {
  it('pins cosmos.gl, and the entry chunk holds neither renderer', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'))
    // An exact version, not a range.
    expect(pkg.dependencies['@cosmos.gl/graph']).toMatch(/^\d+\.\d+\.\d+$/)
    expect(Object.keys(pkg.dependencies)).toContain('sigma')
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-observatory-'))
    execFileSync(process.execPath, [path.join(app, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { cwd: app })
    const files = fs.readdirSync(path.join(out, 'assets')).filter((f) => f.endsWith('.js'))
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8')
    const entry = files.filter((f) => html.includes(f)).map((f) => fs.readFileSync(path.join(out, 'assets', f), 'utf8')).join('\n')
    const all = files.map((f) => fs.readFileSync(path.join(out, 'assets', f), 'utf8')).join('\n')
    expect(all).toMatch(/sigma/)
    expect(files.some((f) => /^cosmos-/.test(f))).toBe(true)
    // The first screen's scripts hold no rendering code: both renderers load when a view asks (FR1451).
    expect(entry).not.toMatch(/luma\.gl|@luma\.gl|cosmos\.gl|@cosmos\.gl/)
    expect(html).not.toMatch(/cosmos-|webgl-device-|GraphView-/)
  }, 120000)
})
