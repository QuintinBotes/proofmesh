import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { normaliseDeclaration } from '../src/indexer/body-hash.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { fileTerms } from '../src/indexer/terms.js'
import { cli, tmpDir } from './helpers.js'

// #624: a cold index waits on fsync while it writes, not after, and reads each token's terms once; neither changes a fact.
describe('#624 a cold index overlaps its waits and does less work per token', () => {
  it('FR3701 makes the fact objects durable from the end of analysis, while the write stages run, not at the seal', async () => {
    const d = tmpDir(), repo = tmpDir('pm-repo-')
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export function a() { return b() }\nexport function b() { return 1 }\n')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    let phase = ''
    const flushedIn: string[] = [], original = EvidenceStore.prototype.flush
    const flush = vi.spyOn(EvidenceStore.prototype, 'flush').mockImplementation(function (this: EvidenceStore) { flushedIn.push(phase); return original.call(this) })
    try {
      const r = await indexRepository(d, repo, (p) => { phase = p.phase })
      expect(r.status).toBe('published')
    } finally { flush.mockRestore() }
    // The captured files are flushed as capture ends; the fact objects as their one batch is written (FR8771), and the rest as analysis ends,
    // before the first write stage is reported.
    expect(flushedIn).toEqual(['capture', 'analyze', 'analyze'])
  }, 120000)

  it('FR3702 gives the same terms with a token memo as without, across files that share it', () => {
    const piece = fc.constantFrom('relationLoader', 'RelationLoader', 'HTTPRequest', 'the', 'a', 'x1', 'é', '名', '$id', '_', ' ', '\n', '.', '"', '2024', 'snake_case')
    const text = fc.array(piece, { maxLength: 40 }).map((p) => p.join(''))
    const memo = new Map<string, string[]>()
    fc.assert(fc.property(text, text, (p, t) => {
      expect([...fileTerms(`src/${p}.ts`, t, memo)]).toEqual([...fileTerms(`src/${p}.ts`, t)])
    }), { numRuns: 2000 })
    // Past its 50,000 tokens the memo is emptied and filled again, with the same terms.
    const many = Array.from({ length: 60_000 }, (_, i) => `fooBar${i}Baz`).join('\n')
    expect([...fileTerms('src/many.ts', many, memo)]).toEqual([...fileTerms('src/many.ts', many)])
    expect([...fileTerms('src/many.ts', many, memo)]).toEqual([...fileTerms('src/many.ts', many)])
  })

  it("FR3702 trims each line's trailing spaces and tabs exactly as the expression did", () => {
    const byExpression = (text: string): string | null => {
      const lines = text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+$/, ''))
      while (lines.length && lines[lines.length - 1] === '') lines.pop()
      const indent = Math.min(...lines.filter((l) => l !== '').map((l) => /^[ \t]*/.exec(l)![0].length))
      const out = lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n')
      return out === '' ? null : out
    }
    const piece = fc.constantFrom('a', ' ', '\t', '\n', '\r', '\r\n', ' ', '\v', '\f', 'é', '\uD835', '\uDC00', '  \t ')
    fc.assert(fc.property(fc.array(piece, { maxLength: 30 }).map((p) => p.join('')), (t) => {
      expect(normaliseDeclaration(t, '', 'module')).toBe(byExpression(t))
    }), { numRuns: 5000 })
  })
})
