import { beforeAll, describe, expect, it } from 'vitest'
import type { FindPracticeData } from '../src/core/generated.js'
import { PRACTICE_DETECTOR_VERSION } from '../src/query/practices.js'
import { expectedFor, fixtureRepo, indexedDataDir, tool } from './helpers.js'

// Practice detection benchmark (#595): a covered site is a detection; the labelled truth is the sites that really have the practice.
type Expected = { language: string; truth: Record<string, string[]>; missed: Record<string, string[]>; false_positives: Record<string, string[]>; floor?: Record<string, { precision: number; recall: number }> }
const PRACTICES = ['circuit-breaker', 'retry', 'timeout', 'bulkhead']
const LANGUAGES = [['csharp', ['practice-cs', 'practice-cs-config']], ['typescript', ['practice-ts']], ['python', ['practice-py']]] as const
const dirs = new Map<string, string>()
const covered = (fixture: string, practice: string) => {
  const d = tool(dirs.get(fixture)!, 'find_practice', { practice, repository_id: undefined, limits: { max_rows: 1000 } }).data as unknown as FindPracticeData
  return d.repositories.flatMap((r) => r.sites.filter((s) => s.coverage === 'covered').map((s) => `${s.path}:${s.line}`))
}
const round = (n: number) => Math.round(n * 100) / 100

describe('FR6000 FR6001 FR6002 FR6003 FR6004 FR6005 practice detection benchmark, with precision and recall per practice and language (fixtures/practice-cs, practice-cs-config, practice-ts, practice-py)', () => {
  beforeAll(async () => { for (const [, fixtures] of LANGUAGES) for (const f of fixtures) dirs.set(f, (await indexedDataDir(fixtureRepo(f))).dataDir) }, 300000)

  const report: string[] = []
  for (const [language, fixtures] of LANGUAGES) {
    for (const practice of PRACTICES) {
      it(`FR6002 ${language} ${practice}: the sites found are the labelled ones less the declared misses plus the declared false positives, at or above the floor`, () => {
        const E = fixtures.map((f) => expectedFor(f) as Expected)
        const found = new Set(fixtures.flatMap((f) => covered(f, practice)))
        const truth = new Set(E.flatMap((e) => e.truth[practice] ?? []))
        const missed = E.flatMap((e) => e.missed[practice] ?? []), extra = E.flatMap((e) => e.false_positives[practice] ?? [])
        expect([...found].sort()).toEqual([...truth].filter((k) => !missed.includes(k)).concat(extra).sort())
        const hits = [...found].filter((k) => truth.has(k)).length
        const precision = found.size ? round(hits / found.size) : 1, recall = truth.size ? round(hits / truth.size) : 1
        const floor = E[0]!.floor![practice]!
        report.push(`${language} ${practice}: precision ${precision} (${hits}/${found.size}), recall ${recall} (${hits}/${truth.size})`)
        expect({ precision, recall }, `${language} ${practice} precision ${precision} recall ${recall}`).toEqual(floor)
        expect(precision).toBeGreaterThanOrEqual(floor.precision)
        expect(recall).toBeGreaterThanOrEqual(floor.recall)
      })
    }
  }

  it('FR6000 the fixtures label every practice in every language, and the forms the detector reads: library, annotation, config and wrapped call', () => {
    for (const [language, fixtures] of LANGUAGES) {
      const E = fixtures.map((f) => expectedFor(f) as Expected)
      for (const practice of PRACTICES) expect(E.flatMap((e) => e.truth[practice] ?? []).length, `${language} ${practice}`).toBeGreaterThan(0)
    }
    // Config: a pipeline registered for the repository covers its calls; wrapped: the call is a lambda handed to the library; annotation: a decorator or attribute on the function.
    expect(covered('practice-cs-config', 'retry')).toEqual(['Rates.cs:14'])
    expect(covered('practice-ts', 'retry')).toEqual(expect.arrayContaining(['src/retry-wrapped.ts:4', 'src/retry-annotation.ts:6', 'src/retry-config.ts:6']))
    expect(covered('practice-py', 'retry')).toEqual(expect.arrayContaining(['retry_tenacity.py:7', 'retry_backoff.py:7']))
  })

  it('FR6001 a wrapper named like a breaker or a retry that is declared in the repository, and a retry loop with no library, are not detected in any language', () => {
    const decoys = { 'practice-cs': 'Decoys.cs', 'practice-ts': 'src/decoys.ts', 'practice-py': 'decoys.py' }
    for (const [fixture, file] of Object.entries(decoys)) {
      for (const practice of PRACTICES) expect(covered(fixture, practice).filter((s) => s.startsWith(`${file}:`)), `${fixture} ${practice}`).toEqual([])
      // The decoys are still outbound calls the practice looks at, so the answer is that they are unprotected, not that they were not seen.
      const d = tool(dirs.get(fixture)!, 'find_practice', { practice: 'circuit-breaker', repository_id: undefined }).data as unknown as FindPracticeData
      expect(d.repositories[0]!.sites.filter((s) => s.path === file).length, fixture).toBeGreaterThanOrEqual(3)
    }
  })

  it('FR6003 the starter names bulkhead, and an unknown practice lists it', () => {
    expect(() => tool(dirs.get('practice-ts')!, 'find_practice', { practice: 'nope' })).toThrow(/bulkhead, circuit-breaker, idempotency, retry, timeout/)
  })

  it('FR6004 find_practice names the detector version that produced each answer', () => {
    const d = tool(dirs.get('practice-ts')!, 'find_practice', { practice: 'retry' }).data as unknown as FindPracticeData
    expect(d.repositories[0]!.definition.detector_version).toBe(PRACTICE_DETECTOR_VERSION)
  })

  it('FR6002 reports the table', () => { console.log(`practice detector ${PRACTICE_DETECTOR_VERSION}\n${report.join('\n')}`) })
})
