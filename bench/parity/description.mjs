// The "description to code" class of the parity benchmark (#248, FR2200 to FR2204): a description in prose, written without the target's
// identifier words, and the symbols that satisfy it, asked of ProofMesh's concept search, Codebase-Memory's `semantic_query` and
// code-graph-rag's `semantic_search` (local models only), scored as recall of the truth set at 1, 5 and 10.
//   sh bench/parity/run.sh --class description-to-code       (then read bench/parity/out/description-to-code.md)
// Usage: node bench/parity/description.mjs --fixture <the parity fixture> [--leak-only]
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { McpClient } from '../graph-bench/mcp-client.mjs'
import { items, sample } from './description-items.mjs'
import { leaks } from './description-leak.mjs'

const ROOT = path.resolve(import.meta.dirname, '../..')
const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1] }
const OUT = path.resolve(process.env.PARITY_OUT ?? path.join(import.meta.dirname, 'out'))
const TOOLS = process.env.PARITY_TOOLS ?? path.join(os.homedir(), '.local/share/proofmesh-parity')
const BAR = 10, KS = [1, 5, 10]
const PIN = { cbm: '0.12.1', cgr: '0.7.129' }
const HF_REVISION = '5604afdc964f6c53782a6813140ade5216b99006'

// FR2203: no description shares a stemmed word of four letters or more with a target's qualified name.
const leaking = items.flatMap((it) => { const l = leaks(it.description, it.truth); return l.length ? [`${it.id}: shares ${l.join(', ')} with its target`] : [] })
if (leaking.length) { console.error(leaking.join('\n')); process.exit(1) }
if (items.length < 40) { console.error(`${items.length} items, at least 40 are required`); process.exit(1) }
if (process.argv.includes('--sample')) { for (const it of sample()) console.log(`${it.id}: ${it.description}\n    truth: ${it.truth.map(([f, q]) => `${f}::${q}`).join(', ')}`); process.exit(0) }
if (process.argv.includes('--leak-only')) { console.log(`${items.length} items, none leaks`); process.exit(0) }

const fixture = fs.realpathSync(arg('--fixture') ?? execFileSync('sh', [path.join(import.meta.dirname, 'fixture.sh')], { encoding: 'utf8' }).trim())
const prov = fs.readFileSync(path.join(fixture, 'PROVENANCE'), 'utf8')
const commit = /commit[: ]+([0-9a-f]{7,40}|test-fixture)/i.exec(prov)?.[1] ?? 'unknown'
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-description-'))
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null }
const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : 0)
const noKeys = { ...process.env }
for (const k of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'KIMI_API_KEY', 'OPENROUTER_API_KEY']) delete noKeys[k]
const which = (bin) => { for (const d of [path.join(TOOLS, 'bin'), ...(process.env.PATH ?? '').split(':')]) { const p = path.join(d, bin); if (fs.existsSync(p)) return p } }
const versionOf = (bin, args) => spawnSync(bin, args, { encoding: 'utf8', env: noKeys }).stdout?.trim() ?? ''

/** A truth member's key in each tool's own naming: ProofMesh `path-without-ext:qname`, the others the dotted path then the qname. */
const pmKey = ([file, q]) => `${file.replace(/\.[tj]sx?$/, '')}:${q}`
const dotted = ([file, q]) => `${file.replace(/\.[tj]sx?$/, '').replace(/\//g, '.')}.${q}`

// Truth must exist in the fixture: every member is a symbol of the ProofMesh snapshot (its kind says what cgr, which embeds functions
// and methods only, can reach).
const data = path.join(scratch, 'pm')
const cli = path.join(ROOT, 'packages/proofmesh/bin/proofmesh.mjs')
const pm = (...a) => execFileSync(process.execPath, [cli, '--data-dir', data, ...a], { stdio: ['ignore', 'pipe', 'pipe'], env: noKeys }).toString()
pm('init'); pm('repo', 'add', fixture)
const tIndex = performance.now(); pm('index', fixture); const pmBuildMs = Math.round(performance.now() - tIndex)

const results = { meta: { fixture: `typeorm @ ${commit}`, items: items.length, bar: BAR, date: new Date().toISOString().slice(0, 10), host: `${os.type()} ${os.release()} ${os.arch()}, Node ${process.version}` }, tools: {} }
const pmClient = new McpClient(process.execPath, [cli, '--data-dir', data, 'mcp', '--tools', 'all'], { env: noKeys })
await pmClient.init()
const repo = (await pmClient.call('list_repositories', {})).json.data.repositories[0].id
const first = await pmClient.call('search_concepts', { repository_id: repo, text: 'warm up', envelope: 'full', limits: { max_rows: 1 } })
const snap = new DatabaseSync(path.join(data, 'snapshots', first.json.snapshot.id + '.db'), { readOnly: true })
const kindOf = new Map(snap.prepare('select s.qualified_name as q, s.kind as k from symbol s').all().map((r) => [r.q, r.k]))
const missing = items.flatMap((it) => it.truth.filter((t) => !kindOf.has(pmKey(t))).map((t) => `${it.id}: ${pmKey(t)} is not a symbol of the fixture`))
if (missing.length) { await pmClient.close(); console.error(missing.join('\n')); process.exit(1) }
const reachableByCgr = (it) => it.truth.some((t) => ['function', 'method', 'constructor'].includes(kindOf.get(pmKey(t))))

/** Asks every item of one tool: ask(description) -> { keys: ranked keys, ms, bytes }; scores the first rank of any truth member. */
async function scoreTool(name, keyOf, ask) {
  const rows = []
  for (const it of items) {
    const truth = new Set(it.truth.map(keyOf))
    const a = await ask(it.description)
    const at = a.keys.findIndex((k) => truth.has(k))
    rows.push({ id: it.id, rank: at < 0 ? null : at + 1, ms: a.ms, bytes: a.bytes, top: a.keys.slice(0, 10) })
  }
  return rows
}
// Each question is asked once: code-graph-rag keeps the vector of a query text it has seen, so a repeat would time its cache, not its model.
const timed = (call) => call()

// ProofMesh: search_concepts over MCP, asked for ten rows; scored on the full envelope, bytes and time of the lean text an agent reads.
results.tools.proofmesh = { label: 'ProofMesh concept search', version: `ProofMesh ${JSON.parse(fs.readFileSync(path.join(ROOT, 'packages/proofmesh/package.json'), 'utf8')).version}`, build_ms: pmBuildMs,
  rows: await scoreTool('proofmesh', pmKey, async (text) => {
    const args = { repository_id: repo, text, limits: { max_rows: 10 } }
    const full = await pmClient.call('search_concepts', { ...args, envelope: 'full' })
    if (full.isError || !full.json) throw new Error(`search_concepts: ${full.text.slice(0, 300)}`)
    const lean = await timed(() => pmClient.call('search_concepts', { ...args, envelope: 'lean' }))
    return { keys: full.json.data.symbols.map((s) => s.qualified_name), ms: lean.ms, bytes: lean.bytes }
  }) }
snap.close(); await pmClient.close()

// ProofMesh with the optional embeddings extension (#435), installed into this run's own data directory: its model is downloaded here, once,
// as a person's `extension add` does; every question after that reads the model from disk. The first call embeds the repository (build_ms).
async function embeddings() {
  const label = 'ProofMesh concept search, mode semantic (embeddings extension)'
  try { pm('extension', 'add', path.join(ROOT, 'packages/proofmesh-embeddings/index.mjs'), '--adapter', 'embeddings') } catch (e) { return notRun('semantic', label, `extension add failed: ${String(e.stderr ?? e.message).slice(-300)}`) }
  const c = new McpClient(process.execPath, [cli, '--data-dir', data, 'mcp', '--tools', 'all'], { env: noKeys })
  try {
    await c.init()
    const ask = (text, envelope) => c.call('search_concepts', { repository_id: repo, text, mode: 'semantic', envelope, limits: { max_rows: 10 } })
    const t0 = performance.now(); await ask('warm up', 'lean'); const build_ms = Math.round(performance.now() - t0)
    results.tools.semantic = { label, version: 'ProofMesh with @proofmesh/embeddings (all-MiniLM-L6-v2, 8-bit ONNX, 23 MB)', build_ms,
      rows: await scoreTool('semantic', pmKey, async (text) => {
        const full = await ask(text, 'full')
        if (full.isError || !full.json) throw new Error(`search_concepts semantic: ${full.text.slice(0, 300)}`)
        const lean = await ask(text, 'lean')
        return { keys: full.json.data.symbols.map((s) => s.qualified_name), ms: lean.ms, bytes: lean.bytes }
      }) }
  } finally { await c.close() }
}

const notRun = (key, label, reason) => { results.tools[key] = { label, not_run: reason }; console.error(`description: ${label} not_run: ${reason}`) }

// Codebase-Memory: search_graph with semantic_query, keywords one by one as its README says (a sentence is not looked up whole).
const STOP = new Set('the and for that with which are its their any every each into onto from than then when while where what who whom whose this these those been being was were has have had not but nor out off over under about after before above below between through during such only same just also can could would should may might will shall one two its itself them they his her him she you your our ours via per'.split(' '))
const keywords = (text) => [...new Set((text.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !STOP.has(w)))]
async function codebaseMemory() {
  const bin = which('codebase-memory-mcp')
  if (!bin) return notRun('cbm', 'Codebase-Memory semantic_query', 'codebase-memory-mcp is not installed (sh bench/parity/install.sh)')
  const v = /(\d+\.\d+\.\d+)/.exec(versionOf(bin, ['--version']))?.[1]
  if (v !== PIN.cbm) return notRun('cbm', 'Codebase-Memory semantic_query', `codebase-memory-mcp ${v ?? 'of unknown version'} is not the pinned ${PIN.cbm}`)
  const env = { ...noKeys, CBM_CACHE_DIR: path.join(scratch, 'cbm') }
  const t0 = performance.now()
  const idx = spawnSync(bin, ['cli', '--quiet', 'index_repository', JSON.stringify({ repo_path: fixture })], { encoding: 'utf8', env, maxBuffer: 1 << 26 })
  const build_ms = Math.round(performance.now() - t0)
  const project = JSON.parse(idx.stdout.trim().split('\n').pop() ?? '{}').project
  if (!project) return notRun('cbm', 'Codebase-Memory semantic_query', `indexing failed: ${(idx.stderr || idx.stdout).slice(0, 300)}`)
  const c = new McpClient(bin, [], { env })
  try {
    await c.init()
    const ask = (kw) => c.call('search_graph', { project, semantic_query: kw, semantic_limit: 10, limit: 10, format: 'json' })
    await ask(['warm', 'up'])
    results.tools.cbm = { label: 'Codebase-Memory semantic_query', version: `Codebase-Memory ${v} (bundled nomic-embed-code)`, build_ms, keywords: 'every keyword of the description',
      rows: await scoreTool('cbm', dotted, async (text) => {
        const r = await timed(() => ask(keywords(text)))
        const rows = r.json?.semantic?.rows
        if (!rows) throw new Error(`search_graph: ${r.text.slice(0, 300)}`)
        return { keys: rows.map(([qn]) => qn.slice(qn.indexOf('.') + 1)), ms: r.ms, bytes: r.bytes }
      }) }
    // Its multi-keyword query takes the minimum cosine, and a word it has no vector for scores about 0, so a sentence's keywords cancel
    // each other out. The second column asks one keyword per call and fuses the rankings (reciprocal rank, k = 60): a client's best use.
    const rank = (r) => { if (!r.json?.semantic?.rows) throw new Error(`search_graph: ${r.text.slice(0, 300)}`); return r.json.semantic.rows.map(([qn]) => qn.slice(qn.indexOf('.') + 1)) }
    results.tools.cbm_fused = { label: 'Codebase-Memory, one keyword per call, fused', version: results.tools.cbm.version, build_ms, keywords: 'each keyword alone',
      rows: await scoreTool('cbm_fused', dotted, async (text) => {
        const r = await timed(async () => {
          const score = new Map(); let ms = 0, bytes = 0
          for (const k of keywords(text)) { const a = await ask([k]); ms += a.ms; bytes += a.bytes; rank(a).forEach((key, i) => score.set(key, (score.get(key) ?? 0) + 1 / (60 + i))) }
          return { ms, bytes, keys: [...score].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([key]) => key) }
        })
        return { keys: r.keys, ms: r.ms, bytes: r.bytes }
      }) }
  } catch (e) { notRun('cbm', 'Codebase-Memory semantic_query', e.message) } finally { await c.close() }
}

// code-graph-rag: semantic_search over MCP on a graph and vectors it built itself (UniXcoder, local, offline).
async function codeGraphRag() {
  const bin = which('cgr')
  if (!bin) return notRun('cgr', 'code-graph-rag semantic_search', 'cgr is not installed (sh bench/parity/install.sh)')
  const v = /(\d+\.\d+\.\d+)/.exec(versionOf(bin, ['--version']))?.[1]
  if (v !== PIN.cgr) return notRun('cgr', 'code-graph-rag semantic_search', `cgr ${v ?? 'of unknown version'} is not the pinned ${PIN.cgr}`)
  const hf = path.join(TOOLS, 'hf-home')
  if (!fs.existsSync(path.join(hf, 'hub/models--microsoft--unixcoder-base/snapshots', HF_REVISION))) return notRun('cgr', 'code-graph-rag semantic_search', `the UniXcoder model at ${HF_REVISION.slice(0, 7)} is not in ${hf} (sh bench/parity/install.sh)`)
  const env = { ...noKeys, CGR_HOME: path.join(scratch, 'cgr'), HF_HOME: hf, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', CGR_TELEMETRY: 'off' }
  const t0 = performance.now()
  const idx = spawnSync(bin, ['start', '--update-graph', '--repo-path', fixture], { encoding: 'utf8', env, maxBuffer: 1 << 28 })
  const build_ms = Math.round(performance.now() - t0)
  if (idx.status !== 0) return notRun('cgr', 'code-graph-rag semantic_search', `indexing exited ${idx.status}: ${(idx.stderr || idx.stdout).slice(-300)}`)
  const c = new McpClient(bin, ['mcp-server', '--read-only'], { cwd: fixture, env })
  try {
    await c.init()
    const ask = (text) => c.call('semantic_search', { natural_language_query: text, top_k: 10 })
    await ask('warm up')
    results.tools.cgr = { label: 'code-graph-rag semantic_search', version: `code-graph-rag ${v} (UniXcoder, ${HF_REVISION.slice(0, 7)})`, build_ms, note: 'embeds functions and methods only',
      rows: await scoreTool('cgr', dotted, async (text) => {
        const r = await timed(() => ask(text))
        if (r.isError) throw new Error(`semantic_search: ${r.text.slice(0, 300)}`)
        return { keys: [...r.text.matchAll(/^\d+\. (\S+) \(type:/gm)].map((m) => m[1].slice(m[1].indexOf('.') + 1)), ms: r.ms, bytes: r.bytes }
      }) }
  } catch (e) { notRun('cgr', 'code-graph-rag semantic_search', e.message) } finally { await c.close() }
}
await codebaseMemory()
await codeGraphRag()
if (process.argv.includes('--embeddings')) await embeddings()

// Scores and the report.
const recall = (rows, k, only) => { const r = rows.filter((x, i) => !only || only(items[i])); return pct(r.filter((x) => x.rank && x.rank <= k).length, r.length) }
const ran = Object.values(results.tools).filter((t) => t.rows)
for (const t of ran) {
  t.recall = Object.fromEntries(KS.map((k) => [k, recall(t.rows, k)]))
  t.recall_reachable = Object.fromEntries(KS.map((k) => [k, recall(t.rows, k, reachableByCgr)]))
  t.median_bytes = median(t.rows.map((r) => r.bytes)); t.median_ms = Math.round(median(t.rows.map((r) => r.ms)) * 10) / 10
}
const pmr = results.tools.proofmesh, sem = results.tools.semantic, alts = ran.filter((t) => t !== pmr && t !== sem)
const best = alts.reduce((b, t) => (!b || t.recall[10] > b.recall[10] ? t : b), null)
const gap = best ? Math.round((best.recall[10] - pmr.recall[10]) * 10) / 10 : null
results.verdict = best === null ? 'undecided: no alternative ran'
  : gap > BAR ? `${pmr.label} trails ${best.label} by ${gap} points of recall at 10: more than ${BAR}, so the extension of #248 option A is warranted`
  : `${pmr.label} ${gap > 0 ? `trails ${best.label} by ${gap} points` : `is ${-gap} points ahead of ${best.label}, the best of the others`} of recall at 10: not more than ${BAR}, so the extension of #248 option A is not warranted`
const semGap = sem?.rows && best ? Math.round((best.recall[10] - sem.recall[10]) * 10) / 10 : null
if (semGap !== null) results.verdict += `; with the embeddings extension (#435) recall at 10 is ${sem.recall[10]} against ${best.recall[10]} for ${best.label}, ${semGap > BAR ? `${semGap} points behind: the bar of ${BAR} is not met` : `${semGap > 0 ? `${semGap} points behind` : `${-semGap} points ahead`}: within the bar of ${BAR}, met`}`
const cols = Object.values(results.tools)
const f = (n) => (n === null || n === undefined ? '-' : Math.round(n).toLocaleString('en'))
const md = [
  `### Description to code (#248): ${items.length} items, recall of the truth set at 1, 5 and 10 (%)`, '',
  `Fixture: typeorm @ ${commit}. Run ${results.meta.date} on ${results.meta.host}. Each question is asked once, after one warm-up call that loads each tool's model; the times are the median over questions. No tool called a hosted model.`, '',
  `| | ${cols.map((t) => t.label).join(' | ')} |`, `|---|${cols.map(() => '---').join('|')}|`,
  `| version | ${cols.map((t) => t.version ?? 'not_run').join(' | ')} |`,
  ...KS.map((k) => `| recall at ${k} | ${cols.map((t) => (t.rows ? t.recall[k] : `not_run: ${t.not_run}`)).join(' | ')} |`),
  `| recall at ${KS.join(' / ')}, the ${items.filter(reachableByCgr).length} items with a function or method target | ${cols.map((t) => (t.rows ? KS.map((k) => t.recall_reachable[k]).join(' / ') : 'not_run')).join(' | ')} |`,
  `| bytes per answer (median) | ${cols.map((t) => (t.rows ? f(t.median_bytes) : 'not_run')).join(' | ')} |`,
  `| ms per question (median) | ${cols.map((t) => (t.rows ? t.median_ms : 'not_run')).join(' | ')} |`,
  `| index build (ms, including embeddings) | ${cols.map((t) => (t.rows ? f(t.build_ms) : 'not_run')).join(' | ')} |`, '',
  `Verdict against the ${BAR}-point bar: ${results.verdict}.`, '',
  'An item is a hit at k when any member of its truth set is among the first k symbols. Bytes are those of the tool\'s own answer for ten rows (ProofMesh: the lean text; the others: what they return).',
].join('\n')
fs.mkdirSync(OUT, { recursive: true })
fs.writeFileSync(path.join(OUT, 'description-to-code.json'), JSON.stringify({ ...results, items: items.map((it, i) => ({ ...it, results: Object.fromEntries(ran.map((t) => [t.label, t.rows[i]])) })) }, null, 1))
fs.writeFileSync(path.join(OUT, 'description-to-code.md'), md + '\n')
console.log(md)
fs.rmSync(scratch, { recursive: true, force: true })
