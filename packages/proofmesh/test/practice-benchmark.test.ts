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

  const coverOf = (fixture: string, practice: string, site: string) => {
    const d = tool(dirs.get(fixture)!, 'find_practice', { practice, limits: { max_rows: 1000 } }).data as unknown as FindPracticeData
    return d.repositories[0]!.sites.find((s) => `${s.path}:${s.line}` === site)
  }

  it('FR6700 FR6701 a timeout or a transport retry given as an option covers the call, with the option as its evidence: axios, httpx, requests, HTTPTransport(retries), HTTPAdapter(max_retries), new HttpClient { Timeout }', () => {
    expect(covered('practice-ts', 'timeout')).toEqual(expect.arrayContaining(['src/timeout-option.ts:3']))
    expect(covered('practice-py', 'timeout')).toEqual(expect.arrayContaining(['timeout_option.py:5', 'timeout_httpx.py:5']))
    expect(covered('practice-py', 'retry')).toEqual(expect.arrayContaining(['retry_config.py:6', 'retry_adapter.py:13']))
    expect(covered('practice-cs', 'timeout')).toContain('Library.cs:54')
    // The adapter's retries are in the function, so the cover is that call's file and line, within the calling function.
    expect(coverOf('practice-py', 'retry', 'retry_config.py:6')!.covered_by).toMatchObject({ within: 'symbol', path: 'retry_config.py', line: 5 })
    expect(coverOf('practice-py', 'retry', 'retry_adapter.py:13')!.covered_by).toMatchObject({ within: 'symbol', path: 'retry_adapter.py', line: 12 })
    // A timeout on the call itself covers that call, at the line of the option when the call spans lines.
    expect(coverOf('practice-py', 'timeout', 'timeout_multiline.py:5')!.covered_by).toMatchObject({ within: 'call', path: 'timeout_multiline.py', line: 7 })
  })

  it('FR6702 an option that turns the practice off covers nothing: timeout=None, timeout: 0, retries=0, max_retries=0, Timeout.InfiniteTimeSpan, and a signal with no timeout', () => {
    const none: Array<[string, string, string]> = [['practice-py', 'timeout', 'timeout_none.py:5'], ['practice-ts', 'timeout', 'src/timeout-zero.ts:3'], ['practice-ts', 'timeout', 'src/timeout-fetch-signal.ts:3'],
      ['practice-py', 'retry', 'retry_zero.py:6'], ['practice-py', 'retry', 'retry_adapter_none.py:8'], ['practice-cs', 'timeout', 'Library.cs:60']]
    for (const [fixture, practice, site] of none) {
      const s = coverOf(fixture, practice, site)
      expect(s, `${fixture} ${practice} ${site} is still a site`).toBeDefined()
      expect(s!.coverage, `${fixture} ${practice} ${site}`).not.toBe('covered')
    }
  })

  it('FR6703 a timeout on one call does not cover a second call in the same function', () => {
    expect(covered('practice-py', 'timeout').filter((s) => s.startsWith('timeout_two.py:'))).toEqual(['timeout_two.py:5'])
  })

  it('FR6704 a call with no module takes the module of a class its function builds, as an inferred match, and the detector is version 3', () => {
    expect(coverOf('practice-py', 'retry', 'retry_config.py:6')).toMatchObject({ coverage: 'covered', basis: 'inferred' })
    expect(PRACTICE_DETECTOR_VERSION).toBe('3')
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
