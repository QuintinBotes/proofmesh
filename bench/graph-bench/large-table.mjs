// The giant-repository table (#628): one depth-1 clone at a time, one cold index each, and a row per repository with the cold time,
// peak memory, tier reached, failures, the 1-minute load and the budget the repository is held to.
//   sh bench/graph-bench/run-large.sh table [vscode roslyn kubernetes rust-analyzer]
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '../..')

// budgetMin is the cold index a repository is held to on an 18-core machine, in minutes: vscode is 1.5 times its 23.0 min run on 3 Dec 2026 (#901);
// roslyn's 45 is still the provisional scaling of the 188 s measured for 29,000 synthetic files; Go and Rust are held to their SCIP-tier runs.
// want is the tier the repository must reach: precise for the languages with an adapter, scip for Go and Rust, whose precise tier is an imported
// SCIP index (#896, #897): `scip` names the indexer, the pinned container it runs in and its pinned release assets (the sha256 GitHub records
// for each archive; rust-analyzer comes from the image's own rustup, so the image digest pins it). Nothing but the container and the downloads
// of those pins touch the network; the indexer itself runs with --network none, on a read-only mount of the clone.
export const REPOS = {
  vscode: { url: 'https://github.com/microsoft/vscode.git', ref: '1.149.0', language: 'typescript', want: 'precise', budgetMin: 35 },
  roslyn: { url: 'https://github.com/dotnet/roslyn.git', ref: 'eef62713f4ac1bd0a07310e85c23cf45135ea71b', language: 'csharp', want: 'precise', budgetMin: 45 },
  // kubernetes requires go 1.26.0 (go.mod), which the corpus's older golang image refuses under GOTOOLCHAIN=local, so it has its own pinned image.
  kubernetes: {
    url: 'https://github.com/kubernetes/kubernetes.git', ref: 'v1.37.3', language: 'go', want: 'scip', budgetMin: 15,
    scip: {
      tool: 'scip-go', version: 'v0.2.9', image: 'golang@sha256:dd1390438221f8eeb6ac8d2c298a22a55a7212a09d2e66bee100f6103e036d62', memory: '12g', capMin: 120,
      assets: {
        arm64: { name: 'scip-go-linux-arm64.tar.gz', sha256: '81a196420b1ee64a8820a59287f4bb9cab1849bc3d4e13c97a3130f75d8540fd' },
        x64: { name: 'scip-go-linux-amd64.tar.gz', sha256: '4ec4e45ecdbe6f43055ed555254e049f46f28389ade438db3d59679651fa1292' },
      },
    },
  },
  'rust-analyzer': {
    url: 'https://github.com/rust-lang/rust-analyzer.git', ref: '2026-11-30', language: 'rust', want: 'scip', budgetMin: 10,
    scip: { tool: 'rust-analyzer', version: '2026-11-09', image: 'rust@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94', platform: 'linux/amd64', memory: '12g', capMin: 90 },
  },
}

/** The SCIP index of a repository (#896, #897): row.scip says which indexer, how long it ran and how large the index is, or why there is none. */
const docker = (...a) => spawnSync('docker', a, { encoding: 'utf8', maxBuffer: 1 << 26 })
const TOOLS = process.env.PROOFMESH_LARGE_TOOLS || path.join(os.homedir(), '.cache/proofmesh/large-tools')

/** The platform the indexer's container runs: the host's own, unless the spec pins one (the rust image is amd64 only). */
const platformOf = (s) => s.platform ?? (os.arch() === 'arm64' ? 'linux/arm64' : 'linux/amd64')

/** The pinned scip-go in TOOLS, downloaded once and checked against the sha256 GitHub records for its archive. */
function fetchScipGo(s, plat) {
  const a = s.assets[plat.endsWith('arm64') ? 'arm64' : 'x64'], exe = path.join(TOOLS, `scip-go-${s.version}-${plat.replace('/', '-')}`)
  if (fs.existsSync(exe)) return exe
  fs.mkdirSync(TOOLS, { recursive: true })
  const tmp = fs.mkdtempSync(path.join(TOOLS, 'dl-')), archive = path.join(tmp, a.name)
  try {
    const got = run('curl', ['-fsSL', '--retry', '2', `https://github.com/scip-code/scip-go/releases/download/${s.version}/${a.name}`, '-o', archive])
    if (got.status !== 0) throw new Error(`download of ${a.name}: ${got.stderr.trim()}`)
    if (createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !== a.sha256) throw new Error(`${a.name} differs from its pinned digest`)
    const x = run('tar', ['-xzf', archive, '-C', tmp, 'scip-go'])
    if (x.status !== 0) throw new Error(`unpacking ${a.name}: ${x.stderr.trim()}`)
    fs.renameSync(path.join(tmp, 'scip-go'), exe); fs.chmodSync(exe, 0o755)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  return exe
}

/** The image's own rust-analyzer component (rustup, online once), kept in TOOLS. */
function fetchRustAnalyzer(s, plat) {
  const exe = path.join(TOOLS, `rust-analyzer-${s.version}-${plat.replace('/', '-')}`)
  if (fs.existsSync(exe)) return exe
  fs.mkdirSync(TOOLS, { recursive: true })
  const r = docker('run', '--rm', '--platform', plat, '-v', `${TOOLS}:/stage`, '--entrypoint', 'sh', s.image, '-c', `rustup component add rust-analyzer >&2 && cp "$(rustup which rust-analyzer)" /stage/ra.tmp`)
  if (r.status !== 0) throw new Error(`rustup component add rust-analyzer: ${r.stderr.trim().split('\n').pop()}`)
  fs.renameSync(path.join(TOOLS, 'ra.tmp'), exe); fs.chmodSync(exe, 0o755)
  return exe
}

/**
 * Runs the language's SCIP indexer in its pinned container and returns the index file. The indexer sees the clone read-only and has no network;
 * what it needs from the network (the image, the indexer, the crates) is fetched first, as run-lang.sh's prepare step does. Never throws: an
 * indexer that is not there or fails gives `{ status, reason }` and the table row says so.
 */
export function scipIndex(spec, clone, work) {
  const s = spec.scip, plat = platformOf(s), out = path.join(work, 'scip-out'), t0 = Date.now()
  const name = `proofmesh-large-${path.basename(work)}`
  try {
    if (docker('version', '--format', '{{.Server.Version}}').status !== 0) return { tool: s.tool, status: 'unavailable', reason: 'docker is not running' }
    if (docker('image', 'inspect', s.image).status !== 0 && docker('pull', '--platform', plat, s.image).status !== 0) return { tool: s.tool, status: 'unavailable', reason: `image ${s.image.slice(0, 19)} could not be pulled` }
    const exe = s.tool === 'scip-go' ? fetchScipGo(s, plat) : fetchRustAnalyzer(s, plat)
    fs.mkdirSync(out)
    const base = ['run', '--rm', '--name', name, '--pull=never', '--platform', plat, '--memory', s.memory, '--memory-swap', s.memory, '-v', `${clone}:/src:ro`, '-v', `${out}:/out`, '-v', `${exe}:/tool/indexer:ro`, '-w', '/src']
    let args
    if (s.tool === 'scip-go') {
      // CGO off and the toolchain local, as `proofmesh scip run` runs it; kubernetes vendors its modules, so nothing is fetched.
      args = [...base, '-e', 'GOTOOLCHAIN=local', '-e', 'GOPROXY=off', '-e', 'CGO_ENABLED=0', '--network', 'none', s.image, '/tool/indexer', '--output', '/out/index.scip']
    } else {
      // The crates are fetched once online into a registry cache; the index run is offline, as run-lang.sh runs it (rust-analyzer 2026-11-09 has no --config-path flag, so build scripts and procedural macros stay on, inside the no-network container).
      const cargo = path.join(work, 'cargo'); fs.mkdirSync(cargo)
      const fetch = docker('run', '--rm', '--platform', plat, '--memory', s.memory, '-v', `${clone}:/src:ro`, '-v', `${cargo}:/usr/local/cargo/registry`, '--entrypoint', 'sh', s.image, '-c', 'mkdir /work && cp -a /src/. /work && cd /work && cargo fetch --locked >&2')
      if (fetch.status !== 0) return { tool: s.tool, status: 'unavailable', reason: `cargo fetch failed: ${fetch.stderr.trim().split('\n').pop()}` }
      const script = `export LD_LIBRARY_PATH=$(rustc --print sysroot)/lib && mkdir /work && cp -a /src/. /work/repo && cd /work/repo && /tool/indexer scip . --output /out/index.scip`
      args = [...base, '-e', 'CARGO_NET_OFFLINE=true', '-v', `${cargo}:/usr/local/cargo/registry`, '--network', 'none', '--entrypoint', 'sh', s.image, '-c', script]
    }
    const t1 = Date.now()
    const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 28, timeout: s.capMin * 60_000 })
    docker('rm', '-f', name)
    const file = path.join(out, 'index.scip')
    if (r.error || r.status !== 0 || !fs.existsSync(file)) return { tool: s.tool, version: s.version, status: 'failed', reason: r.error ? `stopped after ${s.capMin} min` : `exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 200)}`, gen_s: (Date.now() - t1) / 1000 }
    return { tool: s.tool, version: s.version, status: 'ok', file, bytes: fs.statSync(file).size, gen_s: (Date.now() - t1) / 1000, prepare_s: (t1 - t0) / 1000 }
  } catch (e) { return { tool: s.tool, status: 'unavailable', reason: String(e.message).slice(0, 200) } }
}

const tierClass = (t) => (t === 'syntax' ? 'syntax' : t === 'none' ? 'none' : t.startsWith('scip:') ? 'scip' : 'precise')

/** The census of `proofmesh status`: files per language and tier class. The JSON form (`status --json`) lists every tier a language's files are read at; the text form names only the tier of most of them. */
export function tiersOf(status) {
  const out = {}
  if (status.trimStart().startsWith('{')) {
    for (const l of JSON.parse(status).data.languages) {
      const by = (out[l.language] ??= {})
      for (const t of l.tiers) { const k = tierClass(t.tier); by[k] = (by[k] ?? 0) + t.files }
      if (!Object.keys(by).length) delete out[l.language]
    }
    return out
  }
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
  // the census names a language as the adapter spells it (`Rust`, `Go`), the row as the table does
  const t = Object.entries(row.tiers).find(([l]) => l.toLowerCase().replace('#', 'sharp') === row.language)?.[1] ?? {}, total = Object.values(t).reduce((a, b) => a + b, 0)
  const deep = (t.precise ?? 0) + (t.scip ?? 0)
  const reasons = []
  // The census names C# `C#`; a language it does not list at all is a miss, never a vacuous pass.
  if (total === 0) reasons.push(`no ${row.language} files in the census`)
  if (row.want === 'precise' && deep < total) reasons.push(`${total - deep} of ${total} ${row.language} files at the syntax tier`)
  if (row.want === 'syntax' && deep === 0) reasons.push(`${row.language} at the syntax tier, no SCIP index imported`)
  if (row.want === 'scip' && (t.scip ?? 0) === 0) reasons.push(`${row.language} at the syntax tier, ${row.scip?.status === 'ok' ? 'the SCIP index covered no file' : `no SCIP index imported (${row.scip?.tool ?? 'indexer'} ${row.scip?.status ?? 'not run'}${row.scip?.reason ? `: ${row.scip.reason}` : ''})`}`)
  if (row.cold_s > row.budget_min * 60) reasons.push(`cold ${(row.cold_s / 60).toFixed(1)} min over the ${row.budget_min} min budget`)
  if (row.counts?.failed) reasons.push(`${row.counts.failed} files failed`)
  return reasons.length ? `${(row.want === 'syntax' || row.want === 'scip') && deep === 0 && reasons.length === 1 ? 'syntax tier, in budget' : 'missed'}: ${reasons.join('; ')}` : 'met'
}

export function render(rows, machine) {
  const tier = (r) => (Object.entries(r.tiers ?? {}).map(([l, t]) => `${l} ${Object.entries(t).map(([k, n]) => `${k} ${n}`).join(' / ')}`).join('; ') || 'none') + scip(r)
  // the SCIP index, when the repository is held to one: the indexer, what producing it cost (not in the cold time) and its size, or why it is not there
  const scip = (r) => !r.scip ? '' : r.scip.status === 'ok' ? ` (${r.scip.tool} ${r.scip.version}: index ${(r.scip.gen_s / 60).toFixed(1)} min and ${(r.scip.bytes / 2 ** 20).toFixed(0)} MiB, import ${(r.scip.import_s / 60).toFixed(1)} min, in the cold time; producing the index is not)` : ` (${r.scip.tool} ${r.scip.status}: ${r.scip.reason})`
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
  if (spec.scip) {
    row.scip = scipIndex(spec, clone, work)
    if (row.scip.status === 'ok') {
      const ti = Date.now(), r = pm('scip', 'add', clone, row.scip.file, '--name', row.scip.tool)
      row.scip.import_s = (Date.now() - ti) / 1000
      if (r.status !== 0) Object.assign(row.scip, { status: 'failed', reason: `scip add: ${(r.stderr || '').trim().split('\n').pop().slice(0, 200)}` })
    }
    // the index file stays until the work directory goes: `index` reads it again, and a file that is gone counts as a changed index
  }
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
  if (row.outcome === 'finished' && code !== 0) row.outcome = `index exited ${code}: ${(err.split('\n').filter((l) => l.trim() && !/^\[\d+m?\d*s\]/.test(l))[0] ?? '').slice(0, 200)}`
  if (row.outcome === 'finished') { row.cold_s = (Date.now() - t0) / 1000 + (row.scip?.import_s ?? 0); row.tiers = tiersOf(pm('status', clone, '--json').stdout) }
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
  // a run of some repositories keeps the rows of the others from earlier runs, in the table's own order
  const file = path.join(HERE, 'results/large-table.json')
  const kept = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).rows.filter((r) => REPOS[r.name] && !names.includes(r.name)) : []
  const all = [...kept, ...rows].sort((a, b) => Object.keys(REPOS).indexOf(a.name) - Object.keys(REPOS).indexOf(b.name))
  fs.writeFileSync(file, JSON.stringify({ machine, rows: all }, null, 2) + '\n')
  fs.writeFileSync(path.join(HERE, 'results/large-table.md'), render(all, machine))
  console.log(render(all, machine))
}
