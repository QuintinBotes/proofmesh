import type Database from 'better-sqlite3'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import type { CheckBoundariesData } from '../core/generated.js'
import { type Basis, inferredSql } from './basis.js'
import { boundaryAreas, type Policy } from './boundary-policy.js'
import { parseRoles, rolesSql, roleTest } from './tests.js'
import { quote } from './lean.js'

export type Violation = CheckBoundariesData['violations'][number]
type Endpoint = Violation['from']
type Options = { from?: string; to?: string; observedOnly?: boolean; offset?: number; limit?: number; deadline?: number; partial?: boolean; changed?: (id: string, file: string, line: number) => boolean }
export const violationText = (v: Violation) => [quote(v.rule), quote(v.from.name), quote(v.path) + ':' + v.line, '->', quote(v.to.name), v.type, v.basis].join(' ')
const RELATIONS = "'imports','calls','references','inherits','implements'"

function relative(file: string) {
  if (!file || path.posix.isAbsolute(file) || /[\\\x00-\x1f]/.test(file) || file.split('/').some(s => !s || s === '..' || s === '.')) throw new ProofmeshError('INVALID_ARGUMENT', 'Expected a repository-relative path, got ' + file)
  return file
}

/** With options.partial, a check that reaches the deadline returns the violations found so far and sets stopped. */
export function checkBoundaries(db: Database.Database, policy: Policy | undefined, options: Options = {}): CheckBoundariesData & { stopped?: true } {
  const result: CheckBoundariesData & { stopped?: true } = { status: policy ? 'checked' : 'no_rules', rules_hash: policy?.hash ?? null, rules: [], violations: [], total: 0, inferred_omitted: 0 }
  if (!policy) return result
  const denied = boundaryAreas(policy, db)
  if (options.from !== undefined && options.to !== undefined) {
    const from = relative(options.from), to = relative(options.to)
    result.rules = denied(from, to).map(({ name, line }) => ({ name, line }))
    result.status = result.rules.length ? 'denied' : 'allowed'
    return result
  }
  // Index both kinds of internal endpoint once. Assertions may use either the file or its module symbol.
  const points = new Map<string, Endpoint>(), tests = new Set<string>()
  for (const f of db.prepare('select id,path from file').iterate() as Iterable<{ id: string; path: string }>) points.set(f.id, { key: 'file:' + f.path, name: f.path, path: f.path })
  const symbols = db.prepare(`select s.id, s.stable_key, s.name, f.path, ${rolesSql(db)} as roles from symbol s join file f on f.id=s.file_id`)
  for (const s of symbols.iterate() as Iterable<{ id: string; stable_key: string; name: string; path: string; roles: string | null }>) {
    points.set(s.id, { key: s.stable_key, name: s.name, path: s.path })
    if (roleTest(parseRoles(s.roles))) tests.add(s.id)
  }
  // External imports record the package or its subpath, and project dependency facts name manifest packages.
  const packages = new Map<string, string>()
  for (const x of db.prepare('select id,module from external_symbol').iterate() as Iterable<{ id: string; module: string }>) packages.set(x.id, x.module)
  // A project's packages and its module files are read apart: joined in SQL they make projects x modules x packages rows (#1096).
  const projectPackages = new Map<string, Set<string>>(), declared = new Map<string, Set<string>>()
  const uses = db.prepare(`select dep.src, x.name from edge dep join external_symbol x on x.id=dep.dst where dep.type='depends_on_package'`)
  for (const r of uses.iterate() as Iterable<{ src: string; name: string }>) projectPackages.set(r.src, (projectPackages.get(r.src) ?? new Set<string>()).add(r.name))
  const modules = db.prepare(`select own.src, f.path from edge own join symbol m on m.id=own.dst and m.kind='module' join file f on f.id=m.file_id
    where own.type='contains' and own.src in (select src from edge where type='depends_on_package')`)
  for (const r of modules.iterate() as Iterable<{ src: string; path: string }>) {
    const names = projectPackages.get(r.src), had = declared.get(r.path)
    if (names) declared.set(r.path, had ? new Set([...had, ...names]) : names)
  }
  const packageRules = policy.rules.flatMap(rule => rule.may_use ? [rule.may_use.slice('package:'.length)] : [])
  const hasDetails = db.prepare("select 1 from pragma_table_info('assertion') where name='detail'").get()
  const assertions = hasDetails ? 'assertion' : '(select *, null as detail from assertion)'
  // Rules are decided on the assertion alone; only the few rows that break one join their evidence (#1096).
  const rows = db.prepare(`select a.id, a.source_id, coalesce(a.target_id,c.symbol_id) as target, c.symbol_id as candidate, a.type,
    ${inferredSql()} as inferred, json_extract(a.detail,'$.kind') as kind, json_extract(a.detail,'$.package_specifier') as specifier
    from ${assertions} a left join assertion_candidate c on a.target_id is null and c.assertion_id=a.id
    where a.type in (${RELATIONS}) and a.origin <> 'documentation' and (a.target_id is not null or c.symbol_id is not null or json_extract(a.detail,'$.package_specifier') is not null)`)
  const evidence = db.prepare(`select f.path, e.id as evidence_id, e.start_line as line, e.start_byte as byte
    from assertion_evidence ae join evidence e on e.id=ae.evidence_id join file f on f.id=e.file_id where ae.assertion_id=?`)
  type Fact = { id: string; source_id: string; target: string | null; candidate: string | null; type: string; inferred: number; kind: string | null; specifier: string | null }
  type Site = { path: string; evidence_id: string; line: number; byte: number }
  const found: Array<{ violation: Violation; byte: number; candidate: string | null }> = []
  let scanned = 0
  for (const row of rows.iterate() as Iterable<Fact>) {
    if (options.deadline && scanned++ % 512 === 0 && Date.now() > options.deadline) {
      if (!options.partial) throw new ProofmeshError('BUDGET_EXCEEDED', 'Boundary check exceeded timeout_ms')
      result.stopped = true
      break
    }
    const from = points.get(row.source_id)
    if (!from) continue
    let to = row.target ? points.get(row.target) : undefined
    let basis: Basis = row.inferred ? 'inferred' : 'observed'
    if (!to && row.type === 'imports') {
      const specifier = row.target ? packages.get(row.target) : row.specifier
      if (!specifier) continue
      const candidates = [...(declared.get(from.path) ?? []), ...packageRules].sort((a, b) => b.length - a.length)
      const name = candidates.find(pkg => specifier === pkg || specifier.startsWith(pkg + '/')) ??
        specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
      if (!row.target) {
        if (!declared.get(from.path)?.has(name)) continue
        basis = 'inferred'
      }
      to = { key: 'package:' + name, name, path: 'package:' + name }
    }
    if (!to) continue
    const rules = denied(from.path, to.path, tests.has(row.source_id) || tests.has(row.target ?? ''), row.kind === 'type_only')
    if (!rules.length) continue
    for (const site of evidence.iterate(row.id) as Iterable<Site>) {
      if (options.changed && !options.changed(row.source_id, site.path, site.line)) continue
      for (const rule of rules) {
        if (options.observedOnly && basis === 'inferred') { result.inferred_omitted++; continue }
        found.push({ byte: site.byte, candidate: row.candidate, violation: { rule: rule.name, rule_line: rule.line, from, to, type: row.type, basis, path: site.path, line: site.line, assertion_id: row.id, evidence_id: site.evidence_id } })
      }
    }
  }
  // The order SQLite gave before: evidence file, line and byte, then assertion, candidate (null first) and evidence id, byte-wise.
  const text = (a: string | null, b: string | null) => a === b ? 0 : a === null ? -1 : b === null ? 1 : Buffer.compare(Buffer.from(a), Buffer.from(b))
  found.sort((x, y) => text(x.violation.path, y.violation.path) || x.violation.line - y.violation.line || x.byte - y.byte ||
    text(x.violation.assertion_id, y.violation.assertion_id) || text(x.candidate, y.candidate) || text(x.violation.evidence_id, y.violation.evidence_id))
  const offset = options.offset ?? 0
  result.total = found.length
  result.violations = found.slice(offset, offset + (options.limit ?? Infinity)).map(f => f.violation)
  return result
}
