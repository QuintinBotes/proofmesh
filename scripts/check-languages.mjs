// pnpm check:languages (FR218): every language docs/proofmesh/languages.md lists as supported for a tier has a section for that tier
// in fixtures/rosetta/<language>/expected.json, every section accounts for each row of the contract, and the support table is the one
// the expected files give. A benchmark row of the support table (FR3246) marked `supported` must also meet its bar in the latest committed
// bench/graph-bench/results/<language>.json. Usage: node scripts/check-languages.mjs [root]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const read = (root, ...p) => JSON.parse(fs.readFileSync(path.join(root, ...p), 'utf8'))
const TABLE_HEAD = /^\| Language \| Tier \|/

export const contractOf = (root) => read(root, 'fixtures', 'rosetta', 'contract.json')
export const languagesOf = (root) => fs.readdirSync(path.join(root, 'fixtures', 'rosetta'), { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(root, 'fixtures', 'rosetta', d.name, 'expected.json'))).map((d) => d.name).sort()

/** One cell of the support table: the contract rows a tier gives out of those a complete answer holds, and the rows beyond them. */
const cell = (call, section) => {
  const given = section.calls[call].rows.filter((r) => r.role).length
  const extra = section.calls[call].rows.filter((r) => r.extra).length
  // A known defect is a row the tool should not give: it is no support, so it is shown apart, as !n.
  const defect = section.calls[call].rows.filter((r) => r.known_defect).length
  return `${given}/${section.contract[call].roles.length}${extra ? `+${extra}` : ''}${defect ? `!${defect}` : ''}`
}

/** The support table the expected files give, one row per language and tier, in the order of the files. */
export function rosettaTable(root) {
  const contract = contractOf(root)
  const calls = Object.keys(contract.calls)
  const lines = [`| Language | Tier | ${calls.join(' | ')} |`, `|---|---|${calls.map(() => '---').join('|')}|`]
  for (const lang of languagesOf(root)) {
    const expected = read(root, 'fixtures', 'rosetta', lang, 'expected.json')
    for (const [tier, section] of Object.entries(expected.tiers)) lines.push(`| \`${lang}\` | ${tier} | ${calls.map((c) => cell(c, { ...section, contract: contract.calls })).join(' | ')} |`)
  }
  return lines.join('\n')
}

/** What is wrong with one tier section: a call missing, a role neither given nor stated as a gap, one both given and stated, a gap with no reason, an extra row or a known defect with none. */
export function sectionProblems(contract, section, where) {
  const out = []
  for (const [call, spec] of Object.entries(contract.calls)) {
    const got = section.calls?.[call]
    if (!got) { out.push(`${where}: no answer for ${call}`); continue }
    const given = got.rows.filter((r) => r.role).map((r) => r.role)
    const gaps = (got.not_at_tier ?? []).map((g) => g.role)
    for (const r of spec.roles) {
      if (!given.includes(r) && !gaps.includes(r)) out.push(`${where}: ${call}: row ${r} is neither given nor listed under not_at_tier`)
      if (given.includes(r) && gaps.includes(r)) out.push(`${where}: ${call}: row ${r} is both given and listed under not_at_tier`)
    }
    for (const r of [...given, ...gaps]) if (!spec.roles.includes(r)) out.push(`${where}: ${call}: ${r} is no row of the contract`)
    for (const g of got.not_at_tier ?? []) if (!g.reason) out.push(`${where}: ${call}: gap ${g.role} states no reason`)
    for (const r of got.rows) if (!r.role && !r.extra && !r.known_defect) out.push(`${where}: ${call}: row "${r.row}" is neither a contract role nor an extra or a known defect with a reason`)
  }
  return out
}

const BENCH_HEAD = /^\| Benchmark language \| Tier \| Status \|/
const SCIP = 'SCIP fidelity' // the benchmark's name for the SCIP tier, whose scores are fidelity: the truth is read from the same index
const TIER_KEY = { syntax: 'syntax', scip: SCIP, precise: 'precise' } // a row's tier, and its key in the results
const pct = (x) => (x === null || x === undefined ? 'no answer' : `${(x * 100).toFixed(1)}%`)

/** One question's scores against a floor, or why it is not measured. A question the language cannot ask is skipped. */
function floor(results, tier, q, min, lang, out) {
  if (results.not_applicable?.[q]) return
  const where = `${lang}: ${tier === SCIP ? 'scip' : tier} tier is marked supported`
  if (results.unmeasured?.[q]) return void out.push(`${where} but ${q} is not measured: ${results.unmeasured[q]}`)
  const row = results.tiers?.[tier]?.questions?.[q]
  if (!row) return void out.push(`${where} but ${q} has no result`)
  if (!row.expected) return void out.push(`${where} but ${q} has no truth rows`)
  for (const metric of ['recall', 'precision']) {
    if (min[metric] === undefined) continue
    if (row[metric] === null || row[metric] === undefined || row[metric] < min[metric]) out.push(`${where} but ${q} ${metric} is ${pct(row[metric])}, below ${pct(min[metric])} (${row.hits} hit of ${row.reported} returned, ${row.expected} expected)`)
  }
}

/** FR3246: the bars of a tier marked supported in the benchmark table, read from the latest committed results. */
export function benchmarkProblems(root) {
  const doc = fs.readFileSync(path.join(root, 'docs', 'proofmesh', 'languages.md'), 'utf8').split('\n')
  const head = doc.findIndex((l) => BENCH_HEAD.test(l))
  if (head < 0) return ['docs/proofmesh/languages.md has no benchmark support table (a row starting "| Benchmark language | Tier | Status |")']
  const out = []
  for (const line of doc.slice(head + 2)) {
    if (!line.startsWith('|')) break
    const [lang, tier, status] = line.split('|').map((c) => c.trim().replace(/`/g, '')).filter(Boolean)
    if (!['supported', 'experimental'].includes(status)) { out.push(`${lang} ${tier}: status "${status}" is neither supported nor experimental`); continue }
    if (!TIER_KEY[tier]) { out.push(`${lang}: tier "${tier}" is not syntax, scip or precise`); continue }
    if (status !== 'supported') continue
    const file = path.join(root, 'bench', 'graph-bench', 'results', `${lang}.json`)
    if (!fs.existsSync(file)) { out.push(`${lang}: ${tier} tier is marked supported but bench/graph-bench/results/${lang}.json does not exist`); continue }
    const results = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (tier === 'syntax') {
      // An inferred tier: symbol recall 95% and precision 98%, import recall 95%, caller precision 80% and recall 60%, no undeclared cross-module edge.
      const measured = results.tiers?.syntax
      for (const [what, value] of [['symbol recall and precision', measured?.symbols], ['cross-module edges', measured?.cross_module_edges]]) {
        if (value === undefined) out.push(`${lang}: syntax tier is marked supported but ${what} are not measured by the benchmark`)
      }
      if (measured?.symbols && (measured.symbols.recall < 0.95 || measured.symbols.precision < 0.98)) out.push(`${lang}: syntax tier is marked supported but symbol recall is ${pct(measured.symbols.recall)} and precision ${pct(measured.symbols.precision)}, below 95.0% and 98.0%`)
      if (measured?.cross_module_edges > 0) out.push(`${lang}: syntax tier is marked supported but ${measured.cross_module_edges} edges cross modules without a declared dependency`)
      floor(results, 'syntax', 'Q5', { recall: 0.95 }, lang, out)
      for (const q of ['Q1', 'Q2', 'Q3']) floor(results, 'syntax', q, { precision: 0.8, recall: 0.6 }, lang, out)
    } else {
      // An observed tier (SCIP or precise): recall and precision 95% on Q1, Q2, Q4, Q5, Q6 and Q9, 90% on Q3, and a valid shortest path on Q8.
      const key = TIER_KEY[tier]
      for (const q of ['Q1', 'Q2', 'Q4', 'Q5', 'Q6', 'Q9']) floor(results, key, q, { precision: 0.95, recall: 0.95 }, lang, out)
      floor(results, key, 'Q3', { precision: 0.9, recall: 0.9 }, lang, out)
      const path8 = results.tiers?.[key]?.questions?.Q8
      if (!results.not_applicable?.Q8 && !(path8?.valid && path8.hops === path8.shortest)) out.push(`${lang}: ${tier} tier is marked supported but Q8 has no valid shortest path${path8 ? ` (${path8.found ? `${path8.hops} hops, shortest ${path8.shortest}` : 'no path returned'})` : ''}`)
    }
  }
  return out
}

/** Every problem the check finds under root; none means the suite and the documentation agree. */
export function problems(root) {
  const out = []
  const contract = contractOf(root)
  const doc = fs.readFileSync(path.join(root, 'docs', 'proofmesh', 'languages.md'), 'utf8').split('\n')
  const head = doc.findIndex((l) => TABLE_HEAD.test(l))
  if (head < 0) return ['docs/proofmesh/languages.md has no Rosetta support table (a row starting "| Language | Tier |")']
  let end = head
  while (end < doc.length && doc[end].startsWith('|')) end++
  const supported = doc.slice(head + 2, end).map((l) => l.split('|').map((c) => c.trim()).filter(Boolean)).map(([lang, tier]) => ({ lang: lang.replace(/`/g, ''), tier }))
  for (const { lang, tier } of supported) {
    const file = path.join(root, 'fixtures', 'rosetta', lang, 'expected.json')
    if (!fs.existsSync(file)) { out.push(`${lang} is listed as supported for tier ${tier} but fixtures/rosetta/${lang}/expected.json does not exist`); continue }
    const section = read(root, 'fixtures', 'rosetta', lang, 'expected.json').tiers?.[tier]
    if (!section) out.push(`${lang} is listed as supported for tier ${tier} but fixtures/rosetta/${lang}/expected.json has no section for it`)
  }
  for (const lang of languagesOf(root)) {
    for (const [tier, section] of Object.entries(read(root, 'fixtures', 'rosetta', lang, 'expected.json').tiers)) {
      out.push(...sectionProblems(contract, section, `fixtures/rosetta/${lang}/expected.json ${tier}`))
      if (!supported.some((s) => s.lang === lang && s.tier === tier)) out.push(`fixtures/rosetta/${lang}/expected.json has a section for tier ${tier} that docs/proofmesh/languages.md does not list`)
    }
  }
  out.push(...benchmarkProblems(root))
  const table = doc.slice(head, end).join('\n')
  if (!out.length && table !== rosettaTable(root)) out.push('the Rosetta support table in docs/proofmesh/languages.md is not the one the expected files give; replace it with:\n' + rosettaTable(root))
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))
  const found = problems(root)
  if (found.length) { console.error(`FR218 languages: ${found.length} problems\n${found.join('\n')}`); process.exit(1) }
  const n = languagesOf(root).length
  console.log(`FR218 languages ok: ${n} languages, every tier the documentation lists has its Rosetta section and the support table matches`)
}
