#!/usr/bin/env node
// Performance regression gate (#629): `pnpm bench:perf`. Indexes a fixed synthetic corpus (the TypeScript, C# and Python fixtures and the
// syntax-tier mix, each copied `copies` times) cold and after a one-file edit, three times, and judges the median of each metric against
// bench/perf/budgets.json: more than 15% over budget fails. Exit 0 pass, 1 fail, 2 usage, 3 machine too busy (no verdict).
//
//   node bench/perf/gate.mjs [--runs 3] [--out result.json] [--budgets file] [--max-load-per-cpu 2]
//
// Budgets change only with the measurement in the PR: run it, paste the printed medians and the load into budgets.json.
import { spawn, execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT, METRICS, MAX_LOAD_PER_CPU, TOLERANCE, isBusy, judge, median } from './compare.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const cli = path.join(root, 'packages', 'proofmesh', 'bin', 'proofmesh.mjs')
const args = process.argv.slice(2)
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i < 0 ? fallback : args[i + 1] }
const runs = Number(flag('runs', 3)), perCpu = Number(flag('max-load-per-cpu', MAX_LOAD_PER_CPU))
const budgetsFile = path.resolve(flag('budgets', path.join(root, 'bench', 'perf', 'budgets.json')))
if (!Number.isInteger(runs) || runs < 1 || !(perCpu > 0)) { console.error('--runs must be a whole number and --max-load-per-cpu positive'); process.exit(EXIT.usage) }
const budgetFile = JSON.parse(fs.readFileSync(budgetsFile, 'utf8'))
const cpus = os.cpus().length
const loadNow = () => Math.round(os.loadavg()[0] * 100) / 100
const refuse = (load) => { console.error(`machine too busy: 1-minute load ${load} is above ${perCpu} x ${cpus} CPUs = ${perCpu * cpus}. No verdict; run it again when the machine is quiet.`); process.exit(EXIT.busy) }
if (isBusy(loadNow(), cpus, perCpu)) refuse(loadNow())

// The corpus: `copies` of each fixture side by side, committed once so the indexer reads a git repository.
const COPIES = budgetFile.corpus.copies
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-perf-')), repo = path.join(work, 'repo')
for (const name of budgetFile.corpus.fixtures) for (let i = 0; i < COPIES; i++) fs.cpSync(path.join(root, 'fixtures', name, 'repo'), path.join(repo, name, `c${i}`), { recursive: true })
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=perf', '-c', 'user.email=perf@localhost', ...a], { stdio: 'ignore' })
git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'corpus')
const edited = path.join(repo, 'ts-invoicing', 'c0', 'packages', 'format', 'src', 'currency.ts')

const env = {}
for (const [k, v] of Object.entries(process.env)) if (/^(PATH|HOME|TMPDIR|LANG|PROOFMESH_.*|DOTNET_.*|NUGET_.*)$/.test(k)) env[k] = v
const dirSize = (d) => { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); n += e.isDirectory() ? dirSize(p) : e.isFile() ? fs.statSync(p).size : 0 } return n }
const mb = (bytes) => Math.round(bytes / 1048.576) / 1000

// Total RSS of the CLI process and everything below it, sampled while it runs; the peak is the largest sample.
const treeKb = (rootPid) => new Promise((resolve) => execFile('ps', ['-A', '-o', 'pid=,ppid=,rss='], { env: { PATH: env.PATH ?? '' }, timeout: 5000 }, (e, out) => {
  if (e) return resolve(0)
  const kids = new Map(), rss = new Map()
  for (const l of out.trim().split('\n')) { const [pid, ppid, kb] = l.trim().split(/\s+/).map(Number); rss.set(pid, kb); kids.set(ppid, [...(kids.get(ppid) ?? []), pid]) }
  const sum = (pid) => (rss.get(pid) ?? 0) + (kids.get(pid) ?? []).reduce((s, k) => s + sum(k), 0)
  resolve(sum(rootPid))
}))
const run = async (data, a) => {
  const started = performance.now()
  const child = spawn(process.execPath, [cli, '--data-dir', data, ...a], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', peakKb = 0
  child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { err += d })
  const timer = setInterval(() => void treeKb(child.pid).then((kb) => { peakKb = Math.max(peakKb, kb) }), 100)
  const code = await new Promise((resolve) => child.on('close', resolve))
  clearInterval(timer)
  if (code !== 0) throw new Error(`proofmesh ${a.join(' ')} exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`)
  return { ms: Math.round(performance.now() - started), peakKb, out }
}
// `index --timings` prints "  <stage> <ms>" rows under the heading; the stage numbers explain a failure.
const stages = (out) => Object.fromEntries([...(out.split('timings in milliseconds\n')[1]?.split('\n\n')[0] ?? '').matchAll(/^ {2}(.+) (\d+)$/gm)].map((m) => [m[1], Number(m[2])]))

const results = []
try {
  for (let i = 0; i < runs; i++) {
    const data = path.join(work, `data${i}`), load = [loadNow()]
    if (isBusy(load[0], cpus, perCpu)) refuse(load[0])
    await run(data, ['init']); await run(data, ['repo', 'add', repo])
    const cold = await run(data, ['index', repo, '--timings'])
    const coldDisk = dirSize(data)
    const original = fs.readFileSync(edited, 'utf8')
    fs.writeFileSync(edited, `${original}\nexport function perfGateEdit${i}(n: number): number {\n  return n + ${i}\n}\n`)
    const edit = await run(data, ['index', repo])
    load.push(loadNow())
    fs.writeFileSync(edited, original)
    results.push({
      cold_ms: cold.ms, edit_ms: edit.ms, peak_mb: Math.round(Math.max(cold.peakKb, edit.peakKb) / 1024), cold_disk_mb: mb(coldDisk), edit_disk_mb: mb(dirSize(data) - coldDisk),
      load1: Math.max(...load), stages: stages(cold.out),
    })
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) // a detached process may still be closing a file
    if (isBusy(Math.max(...load), cpus, perCpu)) refuse(Math.max(...load)) // measured while the machine became busy: no verdict
  }
} finally { fs.rmSync(work, { recursive: true, force: true }) }

const verdict = judge(results, budgetFile.budgets)
const report = {
  status: verdict.status, tolerance: TOLERANCE, cpus, node: process.version, platform: `${os.platform()} ${os.arch()}`, copies: COPIES, fixtures: budgetFile.corpus.fixtures,
  runs: results, medians: Object.fromEntries(METRICS.map((m) => [m, median(results.map((r) => r[m]))])), load1_max: Math.max(...results.map((r) => r.load1)), rows: verdict.rows,
}
console.log(`load ${results.map((r) => r.load1).join(', ')} (1-minute, ${cpus} CPUs)`)
for (const r of verdict.rows) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.metric.padEnd(13)} median ${r.median ?? '-'}  budget ${r.budget ?? '-'}  limit ${r.limit === null ? '-' : Math.round(r.limit * 1000) / 1000}${r.over === null ? '' : `  ${r.over >= 0 ? '+' : ''}${Math.round(r.over * 1000) / 10}%`}${r.reason ? `  ${r.reason}` : ''}`)
if (verdict.status !== 'pass') console.log(`cold stages of the median-time run (ms): ${JSON.stringify([...results].sort((a, b) => a.cold_ms - b.cold_ms)[results.length >> 1].stages)}`)
console.log(`perf gate: ${verdict.status}`)
if (flag('out')) fs.writeFileSync(flag('out'), `${JSON.stringify(report, null, 2)}\n`)
process.exit(verdict.status === 'pass' ? EXIT.pass : EXIT.fail)
