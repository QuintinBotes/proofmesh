import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from './helpers.js'

// The performance gate's rules (bench/perf, #629) are driven with numbers, so nothing here depends on how fast this machine is.
const compare = () => import(path.join(ROOT, 'bench/perf/compare.mjs'))
const budgets = { cold_ms: 1000, edit_ms: 200, peak_mb: 500, cold_disk_mb: 10, edit_disk_mb: 1 }
const run = (over: Record<string, number> = {}) => ({ ...budgets, ...over })

describe('FR4800 to FR4806 the performance gate judges medians against checked-in budgets and refuses on a busy machine', () => {
  it('FR4801 passes at the limit, fails just over it, judged on the median of three, and a faster run never fails', async () => {
    const { judge } = await compare()
    expect(judge([run(), run(), run()], budgets).status).toBe('pass')
    expect(judge([run({ cold_ms: 1150 }), run({ cold_ms: 1150 }), run({ cold_ms: 1150 })], budgets).status).toBe('pass')
    expect(judge([run({ cold_ms: 1151 }), run({ cold_ms: 1151 }), run({ cold_ms: 1151 })], budgets)).toMatchObject({ status: 'fail' })
    // One slow outlier among three does not move the median; two slow runs do.
    expect(judge([run({ edit_ms: 900 }), run(), run()], budgets).status).toBe('pass')
    expect(judge([run({ edit_ms: 900 }), run({ edit_ms: 900 }), run()], budgets).status).toBe('fail')
    expect(judge([run({ cold_ms: 1 }), run({ cold_ms: 1 }), run({ cold_ms: 1 })], budgets).status).toBe('pass')
    for (const metric of Object.keys(budgets)) expect(judge([run({ [metric]: budgets[metric as keyof typeof budgets] * 1.2 })], budgets).rows.find((r: { metric: string }) => r.metric === metric).ok).toBe(false)
  })

  it('FR4801 does not pass a measurement with no budget or no value', async () => {
    const { judge } = await compare()
    expect(judge([run()], { ...budgets, peak_mb: 0 }).status).toBe('incomplete')
    expect(judge([{ ...run(), peak_mb: Number.NaN }], budgets).status).toBe('incomplete')
    expect(judge([], budgets).status).toBe('incomplete')
  })

  it('FR4800 takes the median of an odd and an even number of runs, and measures the five numbers the issue names', async () => {
    const { median, METRICS } = await compare()
    expect(median([5, 1, 3])).toBe(3)
    expect(median([4, 1, 3, 2])).toBe(2.5)
    expect(METRICS).toEqual(['cold_ms', 'edit_ms', 'peak_mb', 'cold_disk_mb', 'edit_disk_mb'])
    const file = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/perf/budgets.json'), 'utf8'))
    expect(file.corpus.fixtures).toEqual(['ts-invoicing', 'cs-orders', 'py-shop', 'syntax-tier'])
    for (const f of file.corpus.fixtures) expect(fs.existsSync(path.join(ROOT, 'fixtures', f, 'repo'))).toBe(true)
  })

  it('FR4802 calls a machine busy only above twice its CPU count, and the gate then exits 3 before measuring anything', async () => {
    const { isBusy, EXIT } = await compare()
    expect(isBusy(36, 18)).toBe(false)
    expect(isBusy(36.01, 18)).toBe(true)
    expect(isBusy(3, 1, 4)).toBe(false)
    expect(EXIT).toMatchObject({ pass: 0, fail: 1, busy: 3 })
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bench/perf/gate.mjs'), '--max-load-per-cpu', '0.0000001'], { encoding: 'utf8', timeout: 60000 })
    expect(r.status).toBe(3)
    expect(r.stderr).toContain('machine too busy')
    expect(r.stdout).not.toContain('perf gate:')
  })

  it('FR4803 FR4804 FR4805 FR4806 the budget file carries its measurement and load, and the gate is a separate step from verify with its reasons documented', () => {
    const file = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/perf/budgets.json'), 'utf8'))
    expect(file.measurement.load1).toBeGreaterThan(0)
    expect(Object.keys(file.measurement.medians)).toEqual(Object.keys(file.budgets))
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.scripts['bench:perf']).toBe('node bench/perf/gate.mjs')
    expect(pkg.scripts.verify).not.toContain('bench:perf')
    const readme = fs.readFileSync(path.join(ROOT, 'bench/perf/README.md'), 'utf8')
    expect(readme).toMatch(/not part of `pnpm verify`/)
    expect(readme).toMatch(/exit 3/)
    const gate = fs.readFileSync(path.join(ROOT, 'bench/perf/gate.mjs'), 'utf8')
    expect(gate).toContain('--timings')
    expect(gate).toContain('cold stages of the median-time run')
  })
})
