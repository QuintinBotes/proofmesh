// find_rules (#605, FR5300 to FR5305): the business-rule candidates of a snapshot, each with the line that enforces it and the symbol it
// guards, all inferred. The syntax adapter reads the captured content of each C#, TypeScript and Python file (never the working tree)
// in its own process, given a deadline it keeps and killed if it does not; this module maps what it found onto the snapshot's symbols.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import type { EvidenceStore } from '../evidence/store.js'
import { areaOf } from './galaxy.js'
import { MAX_FILE_BYTES, MAX_SOURCE_BYTES } from './structure-search.js'

export const RULE_KINDS = ['validator', 'guard', 'threshold', 'state'] as const
export type RuleKind = typeof RULE_KINDS[number]
type Language = 'csharp' | 'typescript' | 'tsx' | 'python'
const BY_EXTENSION: Record<string, Language> = { cs: 'csharp', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'tsx', jsx: 'tsx', mjs: 'tsx', cjs: 'tsx', py: 'python' }
/** The language a rule is reported in: JavaScript is read with the TSX grammar and reported as TypeScript. */
const REPORTED = (l: Language): 'csharp' | 'typescript' | 'python' => (l === 'tsx' ? 'typescript' : l)
export const RULE_LANGUAGES = ['csharp', 'typescript', 'python'] as const

type Sym = { id: string; stable_key: string; kind: string; name: string; qualified_name: string; start_byte: number; end_byte: number; start_line: number }
type Raw = { kind: RuleKind; enforcement: string; line: number; end_line: number; scope: [number, number]; text: string; target: string | null }
export type RuleRow = {
  kind: RuleKind; enforcement: string; basis: 'inferred'; language: 'csharp' | 'typescript' | 'python'; path: string; line: number; end_line: number
  text: string; target: string | null; area: string; symbol: { id: string; key: string; kind: string; name: string; qualified_name: string } | null
}
export type RulesResult = {
  rules: RuleRow[]; total: number; stopped: 'timeout' | null
  totals: { rules: number; files_scanned: number; by_kind: Record<RuleKind, number>; by_language: Record<string, number>; by_area: Array<{ name: string; count: number }> }
  skipped: { too_large: number; over_budget: number }
}

const extension = (p: string) => { const name = p.slice(p.lastIndexOf('/') + 1), dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot + 1).toLowerCase() : '' }

export function findRules(db: Database.Database, store: EvidenceStore, o: {
  path?: string; paths?: Set<string>; symbol?: { id: string; path: string; kind: string; start_byte: number; end_byte: number }; area?: string; kinds?: RuleKind[]; language?: string
  generated: Set<string>; includeTests: boolean; includeGenerated: boolean; offset: number; maxRows: number; deadline: number
}): RulesResult {
  const result: RulesResult = { rules: [], total: 0, stopped: null, totals: { rules: 0, files_scanned: 0, by_kind: { validator: 0, guard: 0, threshold: 0, state: 0 }, by_language: {}, by_area: [] }, skipped: { too_large: 0, over_budget: 0 } }
  const prefix = o.path?.replace(/\/+$/, '')
  const all = db.prepare(`select path, content_hash from file where disposition = 'indexed' and content_hash is not null${o.includeTests ? '' : ' and pm_is_test(path, null) = 0'} order by path`).all() as Array<{ path: string; content_hash: string }>
  const sent: Array<{ path: string; text: string; language: Language }> = []
  let bytes = 0
  for (const f of all) {
    const lang = BY_EXTENSION[extension(f.path)]
    if (!lang || (o.language && REPORTED(lang) !== o.language)) continue
    if (prefix && f.path !== prefix && !f.path.startsWith(`${prefix}/`)) continue
    if (o.symbol && f.path !== o.symbol.path) continue
    if (o.paths && !o.paths.has(f.path)) continue
    if (o.area && areaOf(f.path) !== o.area) continue
    if (!o.includeGenerated && o.generated.has(f.path)) continue
    const content = store.read(f.content_hash)
    if (!content) continue
    if (content.length > MAX_FILE_BYTES) { result.skipped.too_large++; continue }
    if (bytes + content.length > MAX_SOURCE_BYTES) { result.skipped.over_budget++; continue }
    bytes += content.length
    sent.push({ path: f.path, text: content.toString('utf8'), language: lang })
  }
  result.totals.files_scanned = sent.length
  if (!sent.length) return result
  const reply = scan(sent, o.deadline)
  if (!reply) { result.stopped = 'timeout'; return result }
  result.stopped = reply.stopped
  const symbolsOf = db.prepare('select id, stable_key, kind, name, qualified_name, start_byte, end_byte, start_line from symbol where file_id = (select id from file where path = ?) order by end_byte - start_byte, id')
  const byArea = new Map<string, number>()
  const rows: RuleRow[] = []
  sent.forEach((f, i) => {
    const found = (reply.files[i] ?? []).filter((r) => (!o.kinds || o.kinds.includes(r.kind)) && (!o.symbol || o.symbol.kind === 'module' || (o.symbol.start_byte <= r.scope[0] && r.scope[1] <= o.symbol.end_byte)))
    if (!found.length) return
    const symbols = symbolsOf.all(f.path) as Sym[]
    for (const r of found) {
      // The symbol a rule guards is the innermost one that holds the guarded code whole (its module when nothing smaller does).
      const s = symbols.find((x) => x.start_byte <= r.scope[0] && r.scope[1] <= x.end_byte) ?? null
      const area = areaOf(f.path), language = REPORTED(f.language)
      rows.push({ kind: r.kind, enforcement: r.enforcement, basis: 'inferred', language, path: f.path, line: r.line, end_line: r.end_line, text: r.text, target: r.target, area, symbol: s && { id: s.id, key: s.stable_key, kind: s.kind, name: s.name, qualified_name: s.qualified_name } })
      result.totals.by_kind[r.kind]++
      result.totals.by_language[language] = (result.totals.by_language[language] ?? 0) + 1
      byArea.set(area, (byArea.get(area) ?? 0) + 1)
    }
  })
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)))
  result.total = result.totals.rules = rows.length
  result.totals.by_area = [...byArea].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1))
  result.rules = rows.slice(o.offset, o.offset + o.maxRows)
  return result
}

/** The adapter's answer; null when it was killed at the deadline. */
function scan(files: Array<{ text: string; language: Language }>, deadline: number): { files: Raw[][]; stopped: 'timeout' | null } | null {
  let entry: string
  try { entry = createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax/rules') } catch { throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', 'the syntax adapter is not installed, so find_rules cannot run') }
  // Its own deadline stops the scan and returns what it found; the kill a second later bounds a process that does not.
  const r = spawnSync(process.execPath, ['--max-old-space-size=1024', entry], { input: JSON.stringify({ files: files.map(({ text, language }) => ({ text, language })), deadline }), timeout: Math.max(1, deadline - Date.now()) + 1000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } })
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' || r.signal) return null
  if (r.status !== 0) throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', `the rule reader failed: ${(r.stderr?.toString() ?? '').split('\n').find((l) => l.trim()) ?? `exit ${r.status}`}`)
  return JSON.parse(r.stdout.toString('utf8'))
}
