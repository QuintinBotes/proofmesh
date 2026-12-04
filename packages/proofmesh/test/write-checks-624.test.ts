import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { FactCache } from '../src/indexer/fact-cache.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { cli, tmpDir, withSnapshot } from './helpers.js'

// #624: a whole build checks its rows' CHECK constraints once, before the seal (FR8770), and the fact cache syncs its objects while analysis
// waits (FR8771); FR8772 is the trace of both.
describe('#624 a cold index checks its rows once and syncs its facts while analysis waits', () => {
  /** A repository of the made-up line language, and its adapter installed with a fault (none for the clean one). */
  function setup(fault?: string) {
    const d = tmpDir(), repo = tmpDir('pm-repo-'), adapterDir = tmpDir('pm-adapter-')
    fs.writeFileSync(path.join(repo, 'main.fake'), 'def main\n  call helper\n')
    fs.writeFileSync(path.join(repo, 'lib.fake'), 'def helper\n')
    const entry = path.join(adapterDir, 'linelang.mjs')
    const original = pathToFileURL(path.join(import.meta.dirname, 'fake-adapters', 'linelang.mjs')).href
    fs.writeFileSync(entry, `${fault ? `globalThis.LINELANG_FAULT = ${JSON.stringify(fault)}\n` : ''}await import(${JSON.stringify(original)})\n`)
    for (const args of [['init'], ['repo', 'add', repo], ['adapter', 'add', entry, '--id', 'linelang', '--extension', '.fake=linelang']]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    return { d, repo }
  }

  it('FR8770 FR10121 publishes the rows of a clean whole build, and fails one whose row breaks a CHECK constraint at validation, naming it, with no snapshot published', () => {
    const clean = setup()
    const ok = cli(['--data-dir', clean.d, 'index', clean.repo])
    expect(ok.status, ok.stderr).toBe(0)
    expect(withSnapshot(clean.d, (db) => db.prepare("select name from symbol where kind = 'function' order by name").pluck().all())).toEqual(['helper', 'main'])

    // Each declaration's evidence starts on the line after the one it ends on, which the evidence table's CHECK refuses.
    const broken = setup('lines')
    const r = cli(['--data-dir', broken.d, 'index', broken.repo])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('snapshot validation failed: quick_check: CHECK constraint failed in evidence')
    const c = Catalog.open(broken.d)
    try { expect(c.currentSnapshot(c.repositories()[0]!.id)).toBeUndefined() } finally { c.close() }
  }, 120000)

  it('FR8771 starts syncing the objects of each put as soon as they are written, and flush() resolves once every object put so far is synced', async () => {
    const d = tmpDir(), cache = new FactCache(d)
    const opens = vi.spyOn(fs.promises, 'open')
    try {
      const facts = (name: string) => ({ symbols: [{ name }], relationships: [], file_result: { path: `${name}.ts`, status: 'ok', capabilities: {} } }) as never
      await cache.put('repo', 'typescript', [['k1', facts('a')], ['k2', facts('b')]])
      // Nothing has asked for a flush: the put's own fsyncs run while the caller waits on something else.
      for (let i = 0; i < 200 && opens.mock.calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10))
      expect(opens).toHaveBeenCalledTimes(2)
      await cache.put('repo', 'typescript', [['k3', facts('c')]])
      await cache.flush()
      // Each object once, the last put's included, and none again on a later flush.
      expect(opens).toHaveBeenCalledTimes(3)
      await cache.flush()
      expect(opens).toHaveBeenCalledTimes(3)
      expect(new Set(opens.mock.calls.map((c) => String(c[0]))).size).toBe(3)
      expect(cache.get('k3')).toMatchObject({ symbols: [{ name: 'c' }] })
    } finally {
      opens.mockRestore()
      cache.close()
    }
  })
})
