// The comparison rules of the performance gate (#629), kept free of timing and of the file system so a test can drive them with numbers.
export const METRICS = ['cold_ms', 'edit_ms', 'peak_mb', 'cold_disk_mb', 'edit_disk_mb']
export const TOLERANCE = 0.15
export const MAX_LOAD_PER_CPU = 2

export const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

// busy when the 1-minute load average is above `factor` times the CPU count; a busy machine gives no verdict at all.
export const isBusy = (load1, cpus, factor = MAX_LOAD_PER_CPU) => load1 > factor * cpus

// runs: [{ cold_ms, edit_ms, ... }] one entry per repetition. Each metric is judged on its median against budget * (1 + tolerance).
// Faster than budget never fails. Returns { status: 'pass' | 'fail' | 'incomplete', rows }.
export function judge(runs, budgets, tolerance = TOLERANCE) {
  const rows = METRICS.map((metric) => {
    const budget = budgets[metric]
    const values = runs.map((r) => r[metric]).filter((v) => typeof v === 'number' && Number.isFinite(v))
    if (typeof budget !== 'number' || !(budget > 0) || values.length !== runs.length || !values.length) return { metric, budget, median: null, limit: null, over: null, ok: false, reason: 'no budget or no measurement' }
    const med = median(values), limit = budget * (1 + tolerance)
    return { metric, budget, median: med, limit, over: med / budget - 1, ok: med <= limit, reason: null }
  })
  return { status: rows.some((r) => r.reason) ? 'incomplete' : rows.every((r) => r.ok) ? 'pass' : 'fail', rows }
}

export const EXIT = { pass: 0, fail: 1, usage: 2, busy: 3 }
