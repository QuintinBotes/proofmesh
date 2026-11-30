// #35: does an agent finish tasks with fewer tokens and no more failures with ProofMesh than with built-in tools or Serena?
//   node bench/agent/run.mjs --arms builtin,serena,proofmesh --runs 3 [--tasks N] [--model sonnet] [--parallel 3] [--out DIR]
// Each run is one headless `claude -p` session (the logged-in account; no API key is read). The arms differ only in their MCP
// servers: same model, prompt, budgets and built-in tools (Read, Grep, Glob). Cost per run comes from the session's own
// total_cost_usd. PROOFMESH_AGENT_CAP_USD (default 150) is a hard cap: no run starts unless the money spent plus a reserve of
// the largest run so far for every run in flight and the new one stays under it. Runs are interleaved (rep, task, arm) and
// appended to out/runs.jsonl, so a rerun resumes and a capped run reports exactly what finished.
// Task checks (tasks.json) live outside each arm's working directory, a copy of the pinned fixture (bench/agent/fixture.sh).
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HERE = import.meta.dirname, ROOT = path.join(HERE, '..', '..')
const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1] }
const ARMS = flag('--arms', 'builtin,serena,proofmesh').split(',')
const RUNS = Number(flag('--runs', 3)), MODEL = flag('--model', 'sonnet'), PAR = Number(flag('--parallel', 3))
const CAP = Number(process.env.PROOFMESH_AGENT_CAP_USD ?? 150), RUN_BUDGET = Number(flag('--run-budget', 2))
const OUT = path.resolve(flag('--out', path.join(HERE, 'out')))
const taskSet = JSON.parse(fs.readFileSync(path.join(HERE, 'tasks.json'), 'utf8'))
const TASKS = taskSet.tasks.filter((t) => t.kind.startsWith(flag('--only', ''))).slice(0, Number(flag('--tasks', taskSet.tasks.length)))
const log = (s) => console.error(`agent: ${s}`)
const TOOLS = ['Read', 'Grep', 'Glob'].join(',')
const EDIT_TOOLS = ',Edit,Write' // only for edit tasks, in every arm
const PROMPT = (t) => t.edit ? `Do this task in the TypeScript repository in the current directory. Use only the tools you have.\n\n${t.prompt}` : `Answer this question about the TypeScript repository in the current directory. Use only the tools you have. Finish with one line holding a JSON array of repository-relative file paths and nothing after it.\n\n${t.prompt}`

// ---------- results: one line per finished run ----------
fs.mkdirSync(path.join(OUT, 'transcripts'), { recursive: true })
const RUNS_FILE = path.join(OUT, 'runs.jsonl')
const done = fs.existsSync(RUNS_FILE) ? fs.readFileSync(RUNS_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
// PROOFMESH_AGENT_PRIOR_USD: money an earlier, discarded run already spent, counted toward the cap.
let spent = Number(process.env.PROOFMESH_AGENT_PRIOR_USD ?? 0) + done.reduce((n, r) => n + (r.cost_usd ?? 0), 0)
let maxCost = done.reduce((n, r) => Math.max(n, r.cost_usd ?? 0), 0.05)

// ---------- arms ----------
const FIXTURE = process.env.AGENT_FIXTURE ?? spawnSync('sh', [path.join(HERE, 'fixture.sh')], { encoding: 'utf8' }).stdout.trim()
const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-')))
process.on('exit', () => fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 3 }))
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130))
const arm = {}
for (const a of ARMS) {
  const dir = path.join(WORK, a, 'repo'); fs.mkdirSync(path.dirname(dir)); fs.cpSync(FIXTURE, dir, { recursive: true })
  arm[a] = { cwd: dir, tools: TOOLS, mcp: {} }
}
if (arm.proofmesh) {
  const bin = path.join(ROOT, 'packages/proofmesh/bin/proofmesh.mjs'), data = path.join(WORK, 'proofmesh', 'data'), cwd = arm.proofmesh.cwd
  for (const a of [['init'], ['repo', 'add', cwd], ['index', cwd]]) {
    const r = spawnSync('node', [bin, '--data-dir', data, ...a], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`proofmesh ${a[0]} failed: ${r.stderr}`)
  }
  arm.proofmesh.mcp = { proofmesh: { command: process.execPath, args: [bin, '--data-dir', data, 'mcp', '--tools', 'agent'] } }
  arm.proofmesh.tools += ',mcp__proofmesh'
}
if (arm.serena) {
  const tools = process.env.PARITY_TOOLS ?? path.join(os.homedir(), '.local/share/proofmesh-parity')
  const home = path.join(WORK, 'serena', 'home'), shared = path.join(tools, 'serena-home'); fs.mkdirSync(home, { recursive: true })
  for (const f of ['language_servers']) if (fs.existsSync(path.join(shared, f))) fs.symlinkSync(path.join(shared, f), path.join(home, f))
  arm.serena.mcp = { serena: { command: path.join(tools, 'bin/serena'), env: { SERENA_HOME: home, SERENA_USAGE_REPORTING: 'false' },
    args: ['start-mcp-server', '--context', 'claude-code', '--agent-interface', 'tools', '--project', arm.serena.cwd, '--enable-web-dashboard', 'false', '--open-web-dashboard', 'false', '--enable-gui-log-window', 'false'] } }
  arm.serena.tools += ',mcp__serena'
}

// ---------- one run ----------
const norm = (p) => String(p).replace(/^\.\//, '').replace(/^\/+/, '')
function answerOf(text) {
  const m = [...String(text).matchAll(/\[[^\[\]]*\]/g)].at(-1)
  try { const v = JSON.parse(m?.[0] ?? ''); return Array.isArray(v) ? new Set(v.map(norm)) : null } catch { return null }
}
/** Passes when recall and precision over the truth's files are both at least 0.9. */
function check(task, ans) {
  if (!ans) return { pass: false, recall: 0, precision: 0 }
  const t = new Set(task.truth), hit = [...ans].filter((x) => t.has(x)).length
  const recall = hit / t.size, precision = ans.size ? hit / ans.size : 0
  return { pass: recall >= 0.9 && precision >= 0.9, recall, precision }
}
// Completeness: the compiler is the test. Pass when the function's declaration has the new parameter and no file has more
// diagnostics (by code) than the pristine fixture had.
const TSC = path.join(ROOT, 'node_modules/typescript/bin/tsc')
const diags = (cwd) => {
  const r = spawnSync('node', [TSC, '-p', cwd, '--noEmit', '--pretty', 'false'], { encoding: 'utf8', maxBuffer: 1 << 28 }), m = new Map()
  for (const l of r.stdout.split('\n')) { const x = /^(.+?)\(\d+,\d+\): error (TS\d+)/.exec(l); if (x) { const k = `${path.relative(cwd, path.resolve(x[1]))}|${x[2]}`; m.set(k, (m.get(k) ?? 0) + 1) } }
  return m
}
let baseline = null
function checkEdit(task, cwd) {
  baseline ??= diags(FIXTURE)
  const src = fs.readFileSync(path.join(cwd, task.file), 'utf8')
  const declared = new RegExp(`function\\s+${task.fn}\\s*(<[^>]*>)?\\([^)]*strictMode\\s*:\\s*boolean`).test(src)
  const now = diags(cwd); let worse = 0
  const keys = []; for (const [k, n] of now) if (n > (baseline.get(k) ?? 0)) { worse += n - (baseline.get(k) ?? 0); keys.push(k) }
  return { pass: declared && worse === 0, recall: declared ? 1 : 0, precision: worse === 0 ? 1 : 0, new_errors: worse, new_error_keys: keys }
}
const restore = (c) => { for (const d of ['src', 'test']) { fs.rmSync(path.join(c.cwd, d), { recursive: true, force: true }); fs.cpSync(path.join(FIXTURE, d), path.join(c.cwd, d), { recursive: true }) } }
function runOne(task, a, rep) {
  return new Promise((resolve) => {
    const c = arm[a], t0 = Date.now()
    const argv = ['-p', PROMPT(task), '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project,local', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: c.mcp }),
      '--allowedTools', c.tools + (task.edit ? EDIT_TOOLS : ''), '--no-session-persistence', '--model', MODEL, '--max-budget-usd', String(RUN_BUDGET)]
    const p = spawn('claude', argv, { cwd: c.cwd, env: { ...process.env, ENABLE_TOOL_SEARCH: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', timedOut = false
    const timer = setTimeout(() => { timedOut = true; p.kill('SIGKILL') }, 900_000)
    p.stdout.on('data', (d) => { stdout += d })
    p.on('close', (code) => {
      clearTimeout(timer)
      const lines = stdout.split('\n').flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
      const res = lines.findLast((o) => o.type === 'result')
      const calls = []
      for (const o of lines) if (o.type === 'assistant') for (const x of o.message?.content ?? []) if (x.type === 'tool_use') calls.push({ name: x.name, input: x.input })
      const u = res?.usage ?? {}
      // A tool that failed to start leaves the run to fail or answer without it: it counts as failed or passed on its answer, never dropped.
      const initServers = lines.find((o) => o.type === 'system' && o.subtype === 'init')?.mcp_servers ?? []
      const row = { task: task.id, arm: a, rep, ...(task.edit ? (res && !res.is_error ? checkEdit(task, c.cwd) : { pass: false, recall: 0, precision: 0 }) : check(task, res && !res.is_error ? answerOf(res.result) : null)),
        input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0, cache_read_tokens: u.cache_read_input_tokens ?? 0, cache_write_tokens: u.cache_creation_input_tokens ?? 0,
        tool_calls: calls.length, tools: calls.reduce((m, x) => { m[x.name] = (m[x.name] ?? 0) + 1; return m }, {}), turns: res?.num_turns ?? null, wall_ms: Date.now() - t0, cost_usd: res?.total_cost_usd ?? 0,
        models: Object.keys(res?.modelUsage ?? {}), mcp: initServers.map((s) => `${s.name}:${s.status}`), error: timedOut ? 'timeout' : res?.is_error ? (res.subtype ?? 'error') : res ? null : `exit ${code}` }
      // Transcript: tool names, inputs (paths, symbols, patterns) and the final answer; tool results, which hold code, are dropped.
      fs.writeFileSync(path.join(OUT, 'transcripts', `${a}-${task.id.replace(/[^\w.-]/g, '_')}-${rep}.json`), JSON.stringify({ ...row, calls, answer: res?.result ?? null }, null, 1))
      resolve(row)
    })
  })
}

// ---------- the loop, under the cap ----------
const key = (t, a, r) => `${a}|${t}|${r}`
const finished = new Set(done.map((r) => key(r.task, r.arm, r.rep)))
const queue = []
for (let rep = 0; rep < RUNS; rep++) for (const t of TASKS) for (const a of ARMS) if (!finished.has(key(t.id, a, rep))) queue.push([t, a, rep])
let inflight = 0, capped = false
// Read tasks run in a pool. Edit tasks change the arm's copy, so each arm runs them one at a time and restores the copy after.
const readQ = queue.filter(([t]) => !t.edit), editQ = queue.filter(([t]) => t.edit)
async function worker(q = readQ, after = null) {
  while (q.length) {
    if (spent + (inflight + 1) * maxCost > CAP) { capped = true; if (!inflight) return; await new Promise((r) => setTimeout(r, 2000)); continue }
    const [t, a, rep] = q.shift(); inflight++
    const row = await runOne(t, a, rep); inflight--; after?.(a)
    spent += row.cost_usd; maxCost = Math.max(maxCost, row.cost_usd); done.push(row)
    fs.appendFileSync(RUNS_FILE, JSON.stringify(row) + '\n')
    log(`${a} ${t.id} #${rep}: ${row.pass ? 'pass' : 'FAIL'} $${row.cost_usd.toFixed(3)} (spent $${spent.toFixed(2)} of ${CAP})${row.error ? ` [${row.error}]` : ''}`)
  }
}
if (!args.includes('--report-only')) { log(`${queue.length} runs queued, ${PAR} in parallel, cap $${CAP}`); await Promise.all(Array.from({ length: PAR }, () => worker()))
  await Promise.all(ARMS.map((a) => worker(editQ.filter(([, x]) => x === a), (x) => restore(arm[x])))) }

// ---------- report ----------
const med = (xs, q = 0.5) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] : null }
function wilson(k, n) { if (!n) return [null, null]; const z = 1.96, p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - m) / d, (c + m) / d] }
const pct = (x) => (x == null ? '-' : `${(100 * x).toFixed(0)}%`)
const k = (x) => (x == null ? '-' : Math.round(x).toLocaleString('en'))
const total = (r) => r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_write_tokens
const per = {}
for (const a of ARMS) {
  const rs = done.filter((r) => r.arm === a), n = rs.length, pass = rs.filter((r) => r.pass).length
  per[a] = { n, pass, rate: n ? pass / n : null, ci: wilson(pass, n), tok: rs.map(total), rs }
}
const planned = TASKS.length * RUNS
const complete = ARMS.every((a) => per[a].n >= planned)
const f = (a, g) => k(med(per[a].rs.map(g)))
const rows = ARMS.map((a) => { const p = per[a], [lo, hi] = p.ci
  return `| ${a} | ${p.n}/${planned} | ${p.pass}/${p.n} = ${pct(p.rate)} (${pct(lo)} to ${pct(hi)}) | ${k(med(p.tok))} | ${k(med(p.tok, 0.9))} | ${f(a, (r) => r.input_tokens)} / ${f(a, (r) => r.output_tokens)} / ${f(a, (r) => r.cache_read_tokens)} / ${f(a, (r) => r.cache_write_tokens)} | ${f(a, (r) => r.tool_calls)} | ${(med(p.rs.map((r) => r.wall_ms)) / 1000).toFixed(0)} s | $${p.rs.reduce((x, r) => x + r.cost_usd, 0).toFixed(2)} ($${(p.rs.reduce((x, r) => x + r.cost_usd, 0) / (p.n || 1)).toFixed(3)}/run) |` })
const cmp = (b) => {
  const P = per.proofmesh, B = per[b]; if (!P || !B) return `${b}: not run`
  const r = P.n && B.n ? med(P.tok) / med(B.tok) : null
  return `- vs ${b}: pass rate ${pct(P.rate)} against ${pct(B.rate)} (${P.rate >= B.rate ? 'at least equal' : 'LOWER'}); median tokens ${k(med(P.tok))} against ${k(med(B.tok))}, ratio ${r?.toFixed(2)}x (${b === 'builtin' ? `bar 0.5x: ${r <= 0.5 ? 'met' : 'NOT met'}` : `lower: ${r < 1 ? 'yes' : 'NO'}`}).`
}
const unavailable = done.filter((r) => r.error)
const md = [
  '# Agent gain (#35)', '',
  `Fixture: ${taskSet.fixture}. Truth: ${taskSet.truth}. ${TASKS.length} tasks, ${RUNS} runs per task and arm (${planned} per arm), model \`${MODEL}\` (served as ${[...new Set(done.flatMap((r) => r.models))].join(', ') || '?'}), \`claude -p\` ${spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim()}.`,
  `Spent $${spent.toFixed(2)} of the $${CAP} hard cap. ${complete ? 'All planned runs finished.' : `**INCOMPLETE: the comparison below covers only the runs listed per arm${capped ? ' (the cap stopped the run)' : ''}; nothing is extrapolated.**`}`, '',
  '| arm | runs | pass rate (95% Wilson CI) | median tokens | p90 tokens | median input / output / cache read / cache write | median tool calls | median wall | cost |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |', ...rows, '',
  'Tokens per run are input + output + cache read + cache write. A run passes when its final JSON array has recall and precision of at least 0.9 against the checker truth (edit tasks: see the end).', '',
  '## Comparison', cmp('builtin'), cmp('serena'), '',
  `Runs with an error (counted as run, failed unless the answer still checked): ${unavailable.length}${unavailable.length ? ` (${[...new Set(unavailable.map((r) => `${r.arm}:${r.error}`))].join(', ')})` : ''}.`, '',
  '## Per kind (pass / runs)', '| kind | ' + ARMS.join(' | ') + ' |', '| --- |' + ARMS.map(() => ' --- |').join(''),
  ...[...new Set(TASKS.map((t) => t.kind))].map((kd) => `| ${kd} | ${ARMS.map((a) => { const rs = per[a].rs.filter((r) => r.task.startsWith(`${kd}:`)); return `${rs.filter((r) => r.pass).length}/${rs.length}` }).join(' | ')} |`),
  '', '## Tool usage per arm (runs that called any MCP tool / runs; MCP calls / all calls; by tool)',
  ...ARMS.map((a) => { const rs = per[a].rs, mcp = rs.filter((r) => Object.keys(r.tools ?? {}).some((n) => n.startsWith('mcp__'))).length, all = {}
    for (const r of rs) for (const [n, c] of Object.entries(r.tools ?? {})) all[n] = (all[n] ?? 0) + c
    const calls = Object.values(all).reduce((x, y) => x + y, 0), mc = Object.entries(all).filter(([n]) => n.startsWith('mcp__')).reduce((x, [, y]) => x + y, 0)
    return `- ${a}: ${mcp}/${rs.length} runs; ${mc}/${calls} calls; ${Object.entries(all).sort((x, y) => y[1] - x[1]).map(([n, c]) => `${n.replace('mcp__', '')} ${c}`).join(', ')}` }),
  '', 'Edit tasks (completeness) pass when the function declares the new parameter and the compiler reports no more errors, by file and code, than on the untouched fixture.',
].join('\n') + '\n'
fs.writeFileSync(path.join(OUT, 'results.md'), md)
console.log(md)
