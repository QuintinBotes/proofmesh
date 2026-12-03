import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir, tool } from './helpers.js'
import { encode, type Doc } from './helpers-scip.js'

const GO = 'scip-go gomod example.com/res v1 '
const PKG = `${GO}\`example.com/res\`/`

// kubernetes' audit_policy_test.go declares `type Resource struct { Resource ... }`: the field lies inside the type's span and has its name.
const SOURCE = 'package res\n\ntype Resource struct {\n\tResource string\n}\n\nfunc (r Resource) Name() string { return r.Resource }\n'

describe('FR9765: a SCIP member that has the name of its type is its own symbol (#896)', () => {
  it('indexes a Go struct field named as its struct as a field, apart from the struct, and the index imports without a key collision', () => {
    const repo = fs.realpathSync(tmpDir('pm-member-'))
    fs.writeFileSync(path.join(repo, 'res.go'), SOURCE)
    const docs: Doc[] = [{
      path: 'res.go', language: 'go', typed: true,
      occurrences: [
        { symbol: `${PKG}Resource#`, range: [2, 5, 13], enclosing: [2, 0, 4, 1], def: true },
        { symbol: `${PKG}Resource#Resource.`, range: [3, 1, 9], enclosing: [3, 1, 3, 16], def: true },
        { symbol: `${PKG}Resource#Name().`, range: [6, 20, 24], enclosing: [6, 0, 6, 55], def: true },
      ],
      symbols: [
        { symbol: `${PKG}Resource#`, kind: 49 }, { symbol: `${PKG}Resource#Resource.`, kind: 15 }, { symbol: `${PKG}Resource#Name().`, kind: 26 },
      ],
    }]
    const file = path.join(tmpDir('pm-member-index-'), 'res.scip')
    fs.writeFileSync(file, encode(repo, 'hand-written', docs))
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['scip', 'add', repo, file], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
    const found = tool(d, 'find_symbols', { text: 'Resource', envelope: 'full' }).data as { symbols?: Array<{ kind: string; qualified_name: string }> }
    const rows = (found.symbols ?? []).map((s) => `${s.kind} ${s.qualified_name.replace(/^[^:]*:/, '')}`).sort()
    expect(rows).toEqual(['field Resource.Resource', 'struct Resource'])
  })

  it('FR9766: is in the traceability map and the changelog', () => {
    const root = path.join(import.meta.dirname, '../../..')
    expect(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')).toContain('(#896; FR9765, FR9766)')
    const map = JSON.parse(fs.readFileSync(path.join(root, 'policy/traceability.json'), 'utf8')).items
    for (const n of [9765, 9766]) expect(map[`FR${n}`]).toBeDefined()
  })
})
