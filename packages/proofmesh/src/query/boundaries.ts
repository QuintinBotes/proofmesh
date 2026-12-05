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

/** With a deadline, a check past it returns the violations found so far, marked stopped: a whole prefix of the answer once any is listed. */
export function checkBoundaries(db: Database.Database, policy: Policy | undefined, options: Options = {}): CheckBoundariesData & { stopped?: boolean } {
  const result: CheckBoundariesData & { stopped?: boolean } = { status: policy ? 'checked' : 'no_rules', rules_hash: policy?.hash ?? null, rules: [], violations: [], total: 0, inferred_omitted: 0 }
  if (!policy) return result
  const denied = boundaryAreas(policy, db)
  if (options.from !== undefined && options.to !== undefined) {
    const from = relative(options.from), to = relative(options.to)
    result.rules = denied(from, to).map(({ name, line }) => ({ name, line }))
    result.status = result.rules.length ? 'denied' : 'allowed'
    return result
  }
  // Index both kinds of internal endpoint once. Assertions may use either the file or its module symbol.
  // Each endpoint has a class: the endpoints of one class meet the same rules at either end of a relationship (#1078).
  const points = new Map<string, Endpoint>(), tests = new Set<string>()
  const classes = new Map<string, number>(), samples: Array<[string, boolean]> = [], classOf = new Map<string, number>()
  const classify = (id: string, file: string, test: boolean) => {
    const key = denied.classOf(file) + (test ? ' test' : '')
    let c = classes.get(key)
    if (c === undefined) { classes.set(key, c = samples.length); samples.push([file, test]) }
    classOf.set(id, c)
  }
  for (const f of db.prepare('select id,path from file').iterate() as Iterable<{ id: string; path: string }>) {
    points.set(f.id, { key: 'file:' + f.path, name: f.path, path: f.path })
    classify(f.id, f.path, false)
  }
  const symbols = db.prepare(`select s.id, s.stable_key, s.name, f.path, ${rolesSql(db)} as roles from symbol s join file f on f.id=s.file_id`)
  for (const s of symbols.iterate() as Iterable<{ id: string; stable_key: string; name: string; path: string; roles: string | null }>) {
    points.set(s.id, { key: s.stable_key, name: s.name, path: s.path })
    const test = roleTest(parseRoles(s.roles))
    if (test) tests.add(s.id)
    classify(s.id, s.path, test)
  }
  // External imports record the package or its subpath, and project dependency facts name manifest packages.
  const packages = new Map<string, string>()
  for (const x of db.prepare('select id,module from external_symbol').iterate() as Iterable<{ id: string; module: string }>) packages.set(x.id, x.module)
  // The packages each project declares, and the projects that contain each file's module: joined per file only when an import asks (#1078).
  const projectPackages = new Map<string, string[]>(), fileProjects = new Map<string, string[]>()
  for (const [project, name] of db.prepare(`select dep.src, x.name from edge dep join external_symbol x on x.id=dep.dst where dep.type='depends_on_package'`).raw().iterate() as Iterable<[string, string]>) {
    projectPackages.set(project, [...(projectPackages.get(project) ?? []), name])
  }
  const owned = db.prepare(`select f.path from edge own join symbol m on m.id=own.dst and m.kind='module' join file f on f.id=m.file_id where own.src=? and own.type='contains'`).pluck()
  for (const project of projectPackages.keys()) for (const file of owned.all(project) as string[]) fileProjects.set(file, [...(fileProjects.get(file) ?? []), project])
  const declaredOf = new Map<string, Set<string>>()
  const declared = (file: string) => {
    let names = declaredOf.get(file)
    if (!names) declaredOf.set(file, names = new Set((fileProjects.get(file) ?? []).flatMap(p => projectPackages.get(p)!)))
    return names
  }
  const packageRules = policy.rules.flatMap(rule => rule.may_use ? [rule.may_use.slice('package:'.length)] : [])
  const hasDetails = db.prepare("select 1 from pragma_table_info('assertion') where name='detail'").get()
  // The endpoint a relationship reaches: a symbol or file, or the package an import names; inferred when only a declared dependency names it.
  const target = (from: Endpoint, type: string, id: string | null, specifier: string | null): { to: Endpoint; inferred: boolean } | undefined => {
    const to = id ? points.get(id) : undefined
    if (to || type !== 'imports') return to && { to, inferred: false }
    const spec = id ? packages.get(id) : specifier
    if (!spec) return undefined
    const candidates = [...declared(from.path), ...packageRules].sort((a, b) => b.length - a.length)
    const name = candidates.find(pkg => spec === pkg || spec.startsWith(pkg + '/')) ?? spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')
    if (!id && !declared(from.path).has(name)) return undefined
    return { to: { key: 'package:' + name, name, path: 'package:' + name }, inferred: !id }
  }
  const late = () => options.deadline !== undefined && Date.now() > options.deadline
  // First pass, with no evidence read: the relationships some rule could deny. Between endpoints, the pairs of classes some rule denies
  // pick the resolved edges and the candidate targets in SQL; imports of packages are weighed one by one. A type-only import is taken as any
  // import here; the second pass reads the evidence of those alone, in the order of the answer (#1078).
  // shortcut: the class pairs are all weighed, quadratic in the classes (areas times siblings where a rule compares them), fine for hand-written rules.
  const pairs: Array<[number, number]> = []
  for (const [a, [from, fromTest]] of samples.entries()) for (const [b, [to, toTest]] of samples.entries()) if (denied(from, to, fromTest || toTest).length) pairs.push([a, b])
  const ends = new Set(pairs.flat()), endpoints: Record<string, number> = {}
  for (const [id, c] of classOf) if (ends.has(c)) endpoints[id] = c
  const between = `with c(id, c) as materialized (select key, value from json_each(@endpoints)),
    h(a, b) as materialized (select json_extract(value, '$[0]'), json_extract(value, '$[1]') from json_each(@pairs))`
  const keep = new Set<string>()
  const args = { endpoints: JSON.stringify(endpoints), pairs: JSON.stringify(pairs) }
  if (pairs.length) {
    for (const id of db.prepare(`${between} select e.assertion_id from edge e join c s on s.id=e.src join c t on t.id=e.dst join h on h.a=s.c and h.b=t.c
      where e.type in (${RELATIONS})`).pluck().iterate(args) as Iterable<string>) keep.add(id)
    for (const id of db.prepare(`${between} select a.id from assertion_candidate k join assertion a on a.id=k.assertion_id and a.target_id is null
      join c s on s.id=a.source_id join c t on t.id=k.symbol_id join h on h.a=s.c and h.b=t.c where a.type in (${RELATIONS})`).pluck().iterate(args) as Iterable<string>) keep.add(id)
  }
  const packageImports = [
    db.prepare("select assertion_id, src, dst, null from edge where type='imports' and resolution='resolved_external'").raw(),
    db.prepare(`select id, source_id, null, ${hasDetails ? "json_extract(detail,'$.package_specifier')" : 'null'} from assertion where type='imports' and resolution in ('candidate','ambiguous','unresolved')`).raw(),
  ]
  let scanned = 0, stopped = late()
  for (const pass of stopped ? [] : packageImports) {
    for (const [id, source, to, specifier] of pass.iterate() as Iterable<[string, string, string | null, string | null]>) {
      if (scanned++ % 4096 === 0 && late()) { stopped = true; break }
      const from = points.get(source), reached = from && target(from, 'imports', to, specifier)
      if (reached && denied(from.path, reached.to.path, tests.has(source)).length) keep.add(id)
    }
    if (stopped) break
  }
  const assertions = hasDetails ? 'assertion' : '(select *, null as detail from assertion)'
  const rows = db.prepare(`select a.id, a.source_id, coalesce(a.target_id,c.symbol_id) as target, a.type, a.resolution,
    ${inferredSql()} as inferred, json_extract(a.detail,'$.kind') as kind, json_extract(a.detail,'$.package') as package_dir, json_extract(a.detail,'$.rule') as rule, json_extract(a.detail,'$.package_specifier') as specifier,
    f.path, e.id as evidence_id, e.start_line as line
    from ${assertions} a left join assertion_candidate c on a.target_id is null and c.assertion_id=a.id
    join assertion_evidence ae on ae.assertion_id=a.id join evidence e on e.id=ae.evidence_id join file f on f.id=e.file_id
    where a.id in (select value from json_each(?)) and a.type in (${RELATIONS}) and a.origin <> 'documentation' and (a.target_id is not null or c.symbol_id is not null or json_extract(a.detail,'$.package_specifier') is not null)
    order by f.path, e.start_line, e.start_byte, a.id, c.symbol_id, e.id`)
  type Fact = { id: string; source_id: string; target: string | null; type: string; inferred: number; kind: string | null; package_dir: string | null; rule: string | null; specifier: string | null; path: string; evidence_id: string; line: number }
  const offset = options.offset ?? 0, end = offset + (options.limit ?? Infinity)
  let folded = ''
  for (const row of (stopped ? [] : rows.iterate(JSON.stringify([...keep]))) as Iterable<Fact>) {
    // Past the deadline the violations so far are a whole prefix of the answer, in its order: a cursor continues after them.
    if (late()) { stopped = true; break }
    const from = points.get(row.source_id)
    if (!from || (options.changed && !options.changed(row.source_id, row.path, row.line))) continue
    // A name match of method names is no evidence of dependence (#1090).
    if (row.type === 'implements' && row.inferred) continue
    const reached = target(from, row.type, row.target, row.specifier)
    if (!reached) continue
    const { to } = reached, basis: Basis = row.inferred || reached.inferred ? 'inferred' : 'observed'
    // A Go package import lists each file of the package as a candidate: one row for the import, naming the package directory (#1101).
    const once = row.rule === 'go_import_path' && row.package_dir !== null
    if (once) { if (folded === row.id + row.evidence_id) continue; folded = row.id + row.evidence_id }
    const shown = once ? { key: 'dir:' + row.package_dir, name: row.package_dir!, path: row.package_dir! } : undefined
    for (const rule of denied(from.path, to.path, tests.has(row.source_id) || tests.has(row.target ?? ''), row.kind === 'type_only')) {
      if (options.observedOnly && basis === 'inferred') { result.inferred_omitted++; continue }
      const nth = result.total++
      if (nth >= offset && nth < end) result.violations.push({ rule: rule.name, rule_line: rule.line, from, to: shown ?? to, type: row.type, basis, path: row.path, line: row.line, assertion_id: row.id, evidence_id: row.evidence_id })
    }
  }
  if (stopped) result.stopped = true
  return result
}
