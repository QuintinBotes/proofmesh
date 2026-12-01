// Ask each pinned question of one snapshot through MCP only, as an agent would (issue #9). The targets are
// compiler declaration sites, so ProofMesh finds each by file and line. Prints one JSON object keyed by question id.
//   node ask.mjs <data-dir> <repo> <tier: syntax|scip> <questions.json>
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { McpClient } from './mcp-client.mjs'

const [data, repo, tier, file] = process.argv.slice(2)
const questions = JSON.parse(fs.readFileSync(file))
const cli = fileURLToPath(new URL('../../packages/proofmesh/bin/proofmesh.mjs', import.meta.url))
const client = new McpClient(process.execPath, [cli, '--data-dir', data, 'mcp', '--tools', 'core,extra'], { cwd: repo })
// A walk bounded by max_depth stops there by design; any other stop reason means rows are missing.
const LIMITS = { max_rows: 5000, max_bytes: 5_000_000 }

async function call(tool, args) {
  const r = await client.call(tool, { envelope: 'full', ...args, limits: { ...LIMITS, ...args.limits } })
  if (r.error || r.isError || !r.json?.data || (r.json.completion?.stop_reasons ?? []).some((x) => x !== 'max_depth')) throw new Error(`${tool} incomplete: ${r.text.slice(0, 500)}`)
  return r
}

// The symbol whose declaration span holds each path:line, with its lines, so answers compare with compiler declaration lines.
const spans = new Map()
async function resolve(locations) {
  const todo = [...new Set(locations)].filter((l) => !spans.has(l))
  for (let i = 0; i < todo.length; i += 100) {
    for (const x of (await call('get_symbols_at', { locations: todo.slice(i, i + 100), limits: { max_rows: 100 } })).json.data.results) spans.set(x.location, x.symbol)
  }
}
const place = (path, line) => ({ path, start_line: spans.get(`${path}:${line}`)?.start_line ?? line, end_line: spans.get(`${path}:${line}`)?.end_line ?? line })

try {
  await client.init()
  const answers = {}
  for (const [id, q] of Object.entries(questions)) {
    const at = `${q.path}:${q.line}`
    const files = ['importers', 'dependents', 'roots'].includes(q.class)
    if (!files) await resolve([at])
    let target = spans.get(at)
    // `attr_reader :app, :options` declares two methods on one line, and the line names only one of them: the compiler's own name picks the right one.
    const named = q.symbol ? /([^\s#/.()`]+)\((?:\+\d+)?\)\.$/.exec(q.symbol)?.[1] : undefined
    if (!files && named && target?.name !== named) {
      const hit = (await call('find_symbols', { text: named, path_prefix: q.path, kinds: ['function', 'method'] }).catch(() => undefined))?.json.data.symbols.find((s) => s.path === q.path && s.name === named && s.start_line <= q.line && q.line <= s.end_line)
      if (hit) target = (await call('get_symbol', { symbol_id: hit.id })).json.data.symbol
    }
    if (!files) {
      if (!target?.id || (q.key && target.stable_key !== q.key)) throw new Error(`${id} target missing at ${at}`)
      const lookup = await call('get_symbol', { key: target.stable_key })
      if ((lookup.json.data.symbol.detail?.scip ?? null) !== (tier === 'scip' ? q.symbol : null)) throw new Error(`${id} target indexed in the wrong tier: ${at} (symbol detail ${JSON.stringify(lookup.json.data.symbol.detail)}, wanted ${tier === "scip" ? q.symbol : null})`)
    }
    const subject = { subject_id: target?.id }
    let result, rows
    switch (q.class) {
      case 'callers': {
        // The overloads the compiler's index merges with the target are asked too, and their callers are the target's.
        const others = q.overloads ?? []
        await resolve(others.map((o) => `${o.path}:${o.line}`))
        const answers = []
        for (const id of [target.id, ...others.map((o) => spans.get(`${o.path}:${o.line}`)?.id)]) {
          if (!id) throw new Error(`${q.class}: an overload of ${at} is missing`)
          answers.push(await call('get_relationships', { subject_id: id, direction: 'in', types: ['calls'], include_tests: true }))
        }
        result = { ...answers[0], bytes: answers.reduce((n, a) => n + a.bytes, 0) }
        rows = answers.flatMap((a) => a.json.data.relationships)
        break
      }
      case 'implementers': result = await call('get_relationships', { ...subject, direction: 'in', types: ['implements', 'inherits'], include_tests: true }); rows = result.json.data.relationships.map((r) => r.other); break
      // Files other than the one declaring the type, as the truth counts them: a type referenced in its own file is not another file using it.
      case 'type_users': result = await call('get_relationships', { ...subject, direction: 'in', types: ['references'], include_tests: true }); rows = result.json.data.relationships.map((r) => ({ ...r.other, basis: r.basis })).filter((r) => r.path !== q.path); break
      case 'importers': result = await call('get_relationships', { path: q.path, direction: 'in', types: ['imports'], include_tests: true }); rows = result.json.data.relationships.map((r) => r.other?.path ? r.other : r.site); break
      case 'dependents': result = await call('analyze_impact', { paths: [q.path], types: ['imports'], include_inferred: true, limits: { max_depth: 12 } }); rows = result.json.data.dependents; break
      case 'callers3': result = await call('analyze_impact', { subject_ids: [target.id], types: ['calls'], include_inferred: true, limits: { max_depth: 3 } }); rows = result.json.data.dependents; break
      case 'tests': result = await call('find_tests', { subject_ids: [target.id], include_inferred: true, limits: { max_depth: 3 } }); rows = result.json.data.tests; break
      case 'roots': result = await call('find_entry_points', { ...(q.prefix ? { path_prefix: q.prefix } : {}), include_tests: true }); rows = result.json.data.entries.filter((e) => e.reason === 'not_imported'); break
      case 'path': {
        await resolve([`${q.from.path}:${q.from.line}`])
        result = await call('trace_paths', { source_id: spans.get(`${q.from.path}:${q.from.line}`).id, target_id: target.id, include_inferred: true, limits: { max_depth: 12 } })
        const nodes = result.json.data.paths[0]?.nodes ?? []
        rows = []
        for (const n of nodes) { const s = (await call('get_symbol', { symbol_id: n })).json.data.symbol; rows.push({ path: s.path, start_line: s.start_line, end_line: s.end_line }) }
        break
      }
      default: throw new Error(`${id}: unknown class ${q.class}`)
    }
    // A symbol row names one line; its whole span lets the scorer match it to the compiler's declaration line.
    const symbolic = ['callers3', 'tests', 'implementers'].includes(q.class)
    const line = (r) => r.start_line ?? r.line
    if (symbolic) await resolve(rows.map((r) => `${r.path}:${line(r)}`))
    if (q.class === 'callers') await resolve(rows.map((r) => `${r.other.path}:${r.other.start_line}`))
    const spanned = (r) => (symbolic ? { path: r.path, basis: r.basis, ...place(r.path, line(r)) } : r)
    answers[id] = {
      bytes: result.bytes, ms: result.ms, snapshot: result.json.snapshot.id, conclusion: result.json.data.conclusion,
      rows: q.class === 'callers' ? rows.map((r) => ({ ...r, other: { ...r.other, ...place(r.other.path, r.other.start_line) } })) : rows.map(spanned),
    }
  }
  console.log(JSON.stringify(answers))
} finally {
  await client.close()
}
