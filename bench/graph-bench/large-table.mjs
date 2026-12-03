// The giant-repository table (#628): one depth-1 clone at a time, one cold index each, and a row per repository with the cold time,
// peak memory, tier reached, failures, the 1-minute load and the budget the repository is held to.
//   sh bench/graph-bench/run-large.sh table [vscode roslyn kubernetes rust-analyzer]
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '../..')

// budgetMin is the cold index a repository is held to on an 18-core machine, in minutes. Set on 3 Dec 2026 from the first run on final main
// (load above 18 throughout): 1.5 times the measured vscode (23.0 min), kubernetes (4.0) and rust-analyzer (0.8, floor 2) cold times.
// roslyn never finished (#628), so its 45 is still the provisional scaling of the 188 s measured for 29,000 synthetic files.
// want is the tier the repository must reach: precise for the languages with an adapter, syntax for Go and Rust until a SCIP index is imported.
export const REPOS = {
  vscode: { url: 'https://github.com/microsoft/vscode.git', ref: '1.149.0', language: 'typescript', want: 'precise', budgetMin: 35 },
  roslyn: { url: 'https://github.com/dotnet/roslyn.git', ref: 'eef62713f4ac1bd0a07310e85c23cf45135ea71b', language: 'csharp', want: 'precise', budgetMin: 45 },
  kubernetes: { url: 'https://github.com/kubernetes/kubernetes.git', ref: 'v1.37.3', language: 'go', want: 'syntax', budgetMin: 6 },
  'rust-analyzer': { url: 'https://github.com/rust-lang/rust-analyzer.git', ref: '2026-11-30', language: 'rust', want: 'syntax', budgetMin: 2 },
}

const tierClass = (t) => (t === 'syntax' ? 'syntax' : t === 'none' ? 'none' : t.startsWith('scip:') ? 'scip' : 'precise')

/** The census lines of `proofmesh status`: files per language and tier class. */
export function tiersOf(status) {
  const out = {}
  for (const m of status.matchAll(/^ {2}(\S+)(?: \S+)?: (\d+) files?, tier (\S+),/gm)) {
    const by = (out[m[1]] ??= {}), k = tierClass(m[3])
    by[k] = (by[k] ?? 0) + Number(m[2])
  }
  return out
}

/** What `index` printed and what `/usr/bin/time` said about the process tree. */
export function parseIndex(log, timeText) {
  const peak = {}
  for (const m of (/^adapter peak memory (.*)$/m.exec(log)?.[1] ?? '').matchAll(/(\w+) ([\d.]+) (MiB|GiB)/g)) peak[m[1]] = Math.round(Number(m[2]) * (m[3] === 'GiB' ? 1024 : 1))
  const counts = /discovered (\d+), indexed (\d+), excluded (\d+), unsupported (\d+), failed (\d+)/.exec(log)
  const rss = /(\d+)\s+maximum resident set size/.exec(timeText) // bytes on macOS
  const kb = /Maximum resident set size \(kbytes\): (\d+)/.exec(timeText) // Linux, time -v
  return {
    adapter_peak_mb: peak,
    process_tree_peak_mb: rss ? Math.round(Number(rss[1]) / 2 ** 20) : kb ? Math.round(Number(kb[1]) / 1024) : null,
    counts: counts ? { discovered: +counts[1], indexed: +counts[2], excluded: +counts[3], unsupported: +counts[4], failed: +counts[5] } : null,
    fallbacks: [...log.matchAll(/^adapter (\S+) could not analyse (\d+) files?, so the syntax tier read them: (.*)$/gm)].map((m) => `${m[1]} ${m[2]} files: ${m[3]}`),
    failed_files: [...log.matchAll(/^failed (\S+): (.*)$/gm)].slice(0, 5).map((m) => `${m[1]}: ${m[2]}`),
    memory: [...log.matchAll(/^adapter \S+ (?:passed|needed|ran out of).*$/gm)].map((m) => m[0]),
  }
}

/** `met`, or why not: the tier the repository must reach for its headline language, inside the budget, with no file failed. */
export function verdict(row) {
  if (row.outcome !== 'finished') return `missed: ${row.outcome}`
  const t = row.tiers[row.language] ?? {}, total = Object.values(t).reduce((a, b) => a + b, 0)
  const deep = (t.precise ?? 0) + (t.scip ?? 0)
  const reasons = []
  if (row.want === 'precise' && deep < total) reasons.push(`${total - deep} of ${total} ${row.language} files at the syntax tier`)
  if (row.want === 'syntax' && deep === 0) reasons.push(`${row.language} at the syntax tier, no SCIP index imported`)
  if (row.cold_s > row.budget_min * 60) reasons.push(`cold ${(row.cold_s / 60).toFixed(1)} min over the ${row.budget_min} min budget`)
  if (row.counts?.failed) reasons.push(`${row.counts.failed} files failed`)
  return reasons.length ? `${row.want === 'syntax' && deep === 0 && reasons.length === 1 ? 'syntax tier, in budget' : 'missed'}: ${reasons.join('; ')}` : 'met'
}

export function render(rows, machine) {
  const tier = (r) => Object.entries(r.tiers ?? {}).map(([l, t]) => `${l} ${Object.entries(t).map(([k, n]) => `${k} ${n}`).join(' / ')}`).join('; ') || 'none'
  const fail = (r) => [r.counts ? `${r.counts.failed} files failed` : null, ...(r.fallbacks ?? []), ...(r.failed_files ?? []), ...(r.memory ?? [])].filter(Boolean).join('; ') || 'none'
  const mb = (r) => `${r.process_tree_peak_mb ?? '?'} (adapters ${Object.entries(r.adapter_peak_mb ?? {}).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`
  return [
    `Giant repositories, one cold index each; ${machine.cpu}, ${machine.cores} cores, ${machine.memory_gb} GB, ${machine.platform}`, '',
    '| repository | files | cold | peak MB (process tree) | tier reached | failures | budget | load (start/max/end) | verdict |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.name} ${r.ref.slice(0, 12)} | ${r.files ?? '?'} | ${r.cold_s === null ? 'did not finish' : `${(r.cold_s / 60).toFixed(1)} min`} | ${mb(r)} | ${tier(r)} | ${fail(r)} | ${r.budget_min} min, ${r.want} | ${r.load.map((l) => l.toFixed(0)).join('/')}${r.contended ? ' CONTENDED' : ''} | ${verdict(r)} |`), '',
  ].join('\n')
}

const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28 })

async function measure(name, work) {
  const spec = REPOS[name], clone = path.join(work, 'clone'), data = path.join(work, 'data')
  const row = { name, ref: spec.ref, language: spec.language, want: spec.want, budget_min: spec.budgetMin, outcome: 'finished', cold_s: null, tiers: {}, load: [], contended: false }
  const git = (...a) => { const r = run('git', ['-C', clone, ...a]); if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`); return r.stdout }
  fs.mkdirSync(clone)
  git('init', '-q'); git('remote', 'add', 'origin', spec.url); git('fetch', '-q', '--depth', '1', 'origin', spec.ref); git('checkout', '-q', 'FETCH_HEAD')
  row.files = git('ls-files').split('\n').filter(Boolean).length
  const bin = [process.execPath, path.join(ROOT, 'packages/proofmesh/bin/proofmesh.mjs'), '--data-dir', data]
  const pm = (...a) => run(bin[0], [...bin.slice(1), ...a])
  pm('init'); pm('repo', 'add', clone)
  const load = [os.loadavg()[0]]; let max = load[0]
  const tick = setInterval(() => { max = Math.max(max, os.loadavg()[0]) }, 15_000)
  const t0 = Date.now()
  const child = spawn('/usr/bin/time', [os.platform() === 'darwin' ? '-l' : '-v', ...bin, 'index', clone], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { err += d })
  // twice the budget is the hard cap: a run still going then is a miss, not a hang
  const timer = setTimeout(() => { row.outcome = `still indexing after ${spec.budgetMin * 2} min, stopped`; child.kill('SIGTERM') }, spec.budgetMin * 2 * 60_000)
  const code = await new Promise((r) => child.on('close', r))
  clearTimeout(timer); clearInterval(tick)
  load.push(max, os.loadavg()[0]); row.load = load
  row.contended = max > os.cpus().length
  Object.assign(row, parseIndex(out, err))
  if (row.outcome === 'finished' && code !== 0) row.outcome = `index exited ${code}: ${err.trim().split('\n').pop().slice(0, 300)}`
  if (row.outcome === 'finished') { row.cold_s = (Date.now() - t0) / 1000; row.tiers = tiersOf(pm('status', clone).stdout) }
  return row
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(REPOS)
  for (const n of names) if (!REPOS[n]) { console.error(`unknown repository ${n}; known: ${Object.keys(REPOS).join(', ')}`); process.exit(2) }
  const machine = { cpu: os.cpus()[0].model, cores: os.cpus().length, memory_gb: Math.round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.release()}` }
  const rows = []
  for (const n of names) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `large-${n}-`))
    try { rows.push(await measure(n, work)) } catch (e) { const s = REPOS[n]; rows.push({ name: n, ref: s.ref, language: s.language, want: s.want, budget_min: s.budgetMin, outcome: `could not run: ${e.message.slice(0, 200)}`, cold_s: null, tiers: {}, load: [os.loadavg()[0]], contended: false }) } finally { fs.rmSync(work, { recursive: true, force: true }) }
  }
  fs.writeFileSync(path.join(HERE, 'results/large-table.json'), JSON.stringify({ machine, rows }, null, 2) + '\n')
  fs.writeFileSync(path.join(HERE, 'results/large-table.md'), render(rows, machine))
  console.log(render(rows, machine))
}
