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
type Options = { from?: string; to?: string; observedOnly?: boolean; offset?: number; limit?: number; deadline?: number; changed?: (id: string, file: string, line: number) => boolean }
export const violationText = (v: Violation) => [quote(v.rule), quote(v.from.name), quote(v.path) + ':' + v.line, '->', quote(v.to.name), v.type, v.basis].join(' ')
const RELATIONS = "'imports','calls','references','inherits','implements'"

function relative(file: string) {
  if (!file || path.posix.isAbsolute(file) || /[\\\x00-\x1f]/.test(file) || file.split('/').some(s => !s || s === '..' || s === '.')) throw new ProofmeshError('INVALID_ARGUMENT', 'Expected a repository-relative path, got ' + file)
  return file
}

export function checkBoundaries(db: Database.Database, policy: Policy | undefined, options: Options = {}): CheckBoundariesData {
  const result: CheckBoundariesData = { status: policy ? 'checked' : 'no_rules', rules_hash: policy?.hash ?? null, rules: [], violations: [], total: 0, inferred_omitted: 0 }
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
  const declared = new Map<string, Set<string>>()
  const uses = db.prepare(`select f.path, x.name from edge dep join external_symbol x on x.id=dep.dst
    join edge own on own.src=dep.src and own.type='contains' join symbol m on m.id=own.dst and m.kind='module'
    join file f on f.id=m.file_id where dep.type='depends_on_package'`)
  for (const r of uses.iterate() as Iterable<{ path: string; name: string }>) {
    const names = declared.get(r.path) ?? new Set<string>()
    declared.set(r.path, names.add(r.name))
  }
  const packageRules = policy.rules.flatMap(rule => rule.may_use ? [rule.may_use.slice('package:'.length)] : [])
  const hasDetails = db.prepare("select 1 from pragma_table_info('assertion') where name='detail'").get()
  const assertions = hasDetails ? 'assertion' : '(select *, null as detail from assertion)'
  const rows = db.prepare(`select a.id, a.source_id, coalesce(a.target_id,c.symbol_id) as target, a.type, a.resolution,
    ${inferredSql()} as inferred, json_extract(a.detail,'$.kind') as kind, json_extract(a.detail,'$.package') as package_dir, json_extract(a.detail,'$.rule') as rule, json_extract(a.detail,'$.package_specifier') as specifier,
    f.path, e.id as evidence_id, e.start_line as line
    from ${assertions} a left join assertion_candidate c on a.target_id is null and c.assertion_id=a.id
    join assertion_evidence ae on ae.assertion_id=a.id join evidence e on e.id=ae.evidence_id join file f on f.id=e.file_id
    where a.type in (${RELATIONS}) and a.origin <> 'documentation' and (a.target_id is not null or c.symbol_id is not null or json_extract(a.detail,'$.package_specifier') is not null)
    order by f.path, e.start_line, e.start_byte, a.id, c.symbol_id, e.id`)
  type Fact = { id: string; source_id: string; target: string | null; type: string; inferred: number; kind: string | null; package_dir: string | null; rule: string | null; specifier: string | null; path: string; evidence_id: string; line: number }
  const offset = options.offset ?? 0, end = offset + (options.limit ?? Infinity)
  let scanned = 0, folded = ''
  for (const row of rows.iterate() as Iterable<Fact>) {
    if (options.deadline && scanned++ % 512 === 0 && Date.now() > options.deadline) throw new ProofmeshError('BUDGET_EXCEEDED', 'Boundary check exceeded timeout_ms')
    const from = points.get(row.source_id)
    if (!from || (options.changed && !options.changed(row.source_id, row.path, row.line))) continue
    // A name match of method names is no evidence of dependence (#1090).
    if (row.type === 'implements' && row.inferred) continue
    let to = row.target ? points.get(row.target) : undefined
    // A Go package import lists each file of the package as a candidate: one row for the import, naming the package directory (#1101).
    const once = row.rule === 'go_import_path' && row.package_dir !== null
    if (once) { if (folded === row.id + row.evidence_id) continue; folded = row.id + row.evidence_id }
    const shown = once && to ? { key: 'dir:' + row.package_dir, name: row.package_dir!, path: row.package_dir! } : undefined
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
    for (const rule of denied(from.path, to.path, tests.has(row.source_id) || tests.has(row.target ?? ''), row.kind === 'type_only')) {
      if (options.observedOnly && basis === 'inferred') { result.inferred_omitted++; continue }
      const nth = result.total++
      if (nth >= offset && nth < end) result.violations.push({ rule: rule.name, rule_line: rule.line, from, to: shown ?? to, type: row.type, basis, path: row.path, line: row.line, assertion_id: row.id, evidence_id: row.evidence_id })
    }
  }
  return result
}
