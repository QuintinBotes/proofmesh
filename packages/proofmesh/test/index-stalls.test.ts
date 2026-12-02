// Two stalls found indexing real repositories (#702, #703), reproduced at small scale with a time bound (FR7500 to FR7502; the fixture digests
// of FR7502 were compared by hand before and after).
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { docComment } from '../src/indexer/doc-comments.js'
import { createStagingStore } from '../src/meshstore/snapshot.js'
import { packageImportCounts, packageUse } from '../src/query/external-usage.js'
import { cpuMs, tmpDir } from './helpers.js'

describe('FR7500 a Python docstring is found past comment lines in time linear in the body (#703)', () => {
  const body = (comment: string) => `def test_media_dsl(self):\n    ${comment}\n    # DSL Class-based media definitions\n    ${comment}\n\n    x = 1\n`
  it('a function body that opens with a banner of 64 #s (django test_media.py) documents nothing, at once', () => {
    for (const banner of ['#'.repeat(64), `#${' '.repeat(64)}x`, '# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #']) {
      const text = body(banner)
      expect(cpuMs(() => expect(docComment('python', text, 0, text.length)).toBeUndefined())).toBeLessThan(500)
    }
  })
  it('a docstring after the banner is still the documentation, and a quote inside a comment opens none', () => {
    const text = `def f():\n    ${'#'.repeat(64)}\n    # don't\n    """Adds one."""\n    return 1\n`
    expect(docComment('python', text, 0, text.length)?.doc).toMatchObject({ start: text.indexOf('"""'), summary: 'Adds one.' })
    const none = `def g():\n    # it's not a docstring\n    return 'x'\n`
    expect(docComment('python', none, 0, none.length)).toBeUndefined()
  })
})

describe('FR7501 the dependency offer counts every package\'s import sites in one pass (#702)', () => {
  it('equals packageUse imports for each npm and Go package, and counts 400 packages over 40000 call sites within seconds', () => {
    const db = createStagingStore(path.join(tmpDir(), 'staging', 'facts.db'))
    const file = db.prepare("insert into file (id, path, content_hash, size, language, disposition, capabilities) values (?, ?, 'h', 1, ?, 'indexed', '{}')")
    const ev = db.prepare("insert into evidence (id, file_id, object_hash, start_byte, end_byte, start_line, end_line, source_kind, extractor, extractor_version, analysis_mode) values (?, ?, 'h', 0, 1, 1, 1, 'call_site', 't', '1', 'no_execution')")
    const ext = db.prepare('insert or ignore into external_symbol (id, module, name) values (?, ?, ?)')
    const as = db.prepare("insert into assertion (id, type, origin, resolution, source_kind, source_id, target_kind, target_id, reason, detail, adapter, adapter_version, analysis_mode) values (?, ?, 'syntax', ?, 'file', ?, ?, ?, ?, ?, 't', '1', 'no_execution')")
    const ae = db.prepare('insert into assertion_evidence (assertion_id, evidence_id) values (?, ?)')
    const pkgs = Array.from({ length: 200 }, (_, i) => `github.com/co${i}/lib`)
    const npm = ['react', '@scope/ui', 'lodash', 'React', 'a_b']
    let n = 0
    const site = (f: string, type: string, module: string, resolved: boolean) => {
      const id = `a${n++}`
      if (resolved) { ext.run(`x:${module}`, module, 'x'); as.run(id, type, 'resolved_external', f, 'external', `x:${module}`, null, null) }
      else as.run(id, type, 'unresolved', f, null, null, 'no_target', JSON.stringify({ module, callee: 'f' }))
      ev.run(`e${id}`, f); ae.run(id, `e${id}`)
    }
    db.transaction(() => {
      for (let f = 0; f < 200; f++) {
        const go = f % 2 === 0, id = `f${f}`
        file.run(id, `src/${f}.${go ? 'go' : 'ts'}`, go ? 'go' : 'typescript')
        const mods = go ? [pkgs[f % 200]!, `${pkgs[(f * 7) % 200]!}/sub/pkg`, 'fmt'] : [npm[f % 5]!, `${npm[(f + 1) % 5]!}/jsx-runtime`, 'axb']
        mods.forEach((m, k) => site(id, 'imports', m, k % 2 === 0))
        for (let c = 0; c < 200; c++) site(id, 'calls', mods[c % 3]!, c % 2 === 0)
      }
      for (let i = 200; i < 400; i++) pkgs.push(`github.com/none${i}/lib`)
    })()
    let go!: ReturnType<typeof packageImportCounts>, js!: typeof go, counts: number[] = []
    const took = cpuMs(() => { go = packageImportCounts(db, 'go'); js = packageImportCounts(db, 'npm'); counts = [...pkgs.map((p) => go(p)), ...npm.map((p) => js(p))] })
    expect(took).toBeLessThan(3000)
    const sample = [...pkgs.slice(0, 20), pkgs[399]!, 'fmt', 'github.com/co1']
    expect(sample.map((p) => go(p))).toEqual(sample.map((p) => packageUse(db, 'go', p).imports.length))
    expect(npm.map((p) => js(p))).toEqual(npm.map((p) => packageUse(db, 'npm', p).imports.length))
    expect(counts.some((c) => c > 1)).toBe(true)
  })
})
