// Rule changes (#606, FR5600 to FR5604): the business-rule candidates (find_rules) of the base snapshot whose enforcing lines a diff edits or
// removes, for impact_completeness with include_rules. A rule is touched when a line the diff changed (moved lines are no change, FR110)
// falls inside its enforcing statement; it is edited when head holds the same rule, else removed. Rules a diff adds are not listed.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import type { Diff } from './completeness.js'
import { findRules, type RuleRow } from './rules.js'
import { registerTestFilter } from './tests.js'

export type RuleChange = {
  change: 'edited' | 'removed'; kind: RuleRow['kind']; enforcement: string; basis: 'inferred'; language: RuleRow['language']
  path: string; line: number; end_line: number; text: string; target: string | null; area: string
  symbol: { key: string; kind: string; name: string; qualified_name: string } | null
  head: { path: string; line: number; end_line: number; text: string } | null
}
export type RuleChanges = { rows: RuleChange[]; total: number; files_scanned: number; stopped: boolean; skipped: { too_large: number; over_budget: number } }

type Side = { db: Database.Database; generated: Set<string> }
// shortcut: the guarded symbol is named without its module (`src/a:place` is `place`), so a file that moved keeps its rules; a language whose names hold no `:` compares whole names, so a moved file there reads as removed and added.
const guarded = (r: RuleRow) => (r.symbol ? r.symbol.qualified_name.slice(r.symbol.qualified_name.indexOf(':') + 1) : null)
const same = (a: RuleRow, b: RuleRow) => a.kind === b.kind && a.enforcement === b.enforcement && a.target === b.target && guarded(a) === guarded(b)
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function ruleChanges(base: Side, head: Side, store: EvidenceStore, diff: Pick<Diff, 'base' | 'renamed'>, o: { deadline: number }): RuleChanges {
  // A snapshot opened for the diff has no test filter yet (findRules leaves test code out through it).
  for (const db of new Set([base.db, head.db])) registerTestFilter(db)
  const scan = (side: Side, paths: Set<string>) => findRules(side.db, store, { paths, generated: side.generated, includeTests: false, includeGenerated: false, offset: 0, maxRows: Number.MAX_SAFE_INTEGER, deadline: o.deadline })
  const out: RuleChanges = { rows: [], total: 0, files_scanned: 0, stopped: false, skipped: { too_large: 0, over_budget: 0 } }
  const note = (r: ReturnType<typeof scan>) => { out.files_scanned += r.totals.files_scanned; out.stopped ||= r.stopped !== null; out.skipped.too_large += r.skipped.too_large; out.skipped.over_budget += r.skipped.over_budget }
  const before = scan(base, new Set(diff.base.keys()))
  note(before)
  const touched = before.rules.filter((r) => diff.base.get(r.path)?.some(([s, e]) => s <= r.end_line && e >= r.line))
  if (!touched.length) return out
  const moved = new Map([...diff.renamed].map(([to, from]) => [from, to]))
  const headPath = (p: string) => moved.get(p) ?? p
  const after = scan(head, new Set(touched.map((r) => headPath(r.path))))
  note(after)
  const claimed = new Set<RuleRow>()
  for (const r of touched) {
    const here = after.rules.filter((x) => x.path === headPath(r.path) && !claimed.has(x) && same(r, x))
    const twin = here.find((x) => x.text === r.text) ?? here.sort((a, b) => Math.abs(a.line - r.line) - Math.abs(b.line - r.line))[0]
    if (twin) claimed.add(twin)
    out.rows.push({
      change: twin ? 'edited' : 'removed', kind: r.kind, enforcement: r.enforcement, basis: 'inferred', language: r.language, path: r.path, line: r.line, end_line: r.end_line, text: r.text,
      target: r.target, area: r.area, symbol: r.symbol && { key: r.symbol.key, kind: r.symbol.kind, name: r.symbol.name, qualified_name: r.symbol.qualified_name },
      head: twin ? { path: twin.path, line: twin.line, end_line: twin.end_line, text: twin.text } : null,
    })
  }
  out.rows.sort((a, b) => cmp(a.path, b.path) || a.line - b.line || cmp(a.kind, b.kind))
  out.total = out.rows.length
  return out
}
