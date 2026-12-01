// The service identity map (#590): each service declared once, in a repository's .proofmesh/services.yaml, with the names it goes by. The
// map is declared, then verified against the registered repositories and, optionally, against the telemetry a runtime emitted. A name the
// map does not list is never matched to a service by similarity: it is reported for review.
import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import { ProofmeshError } from '../core/errors.js'
import { canonicalJson, sha256 } from '../core/hash.js'
import { check } from '../core/schemas.js'
import type { RepositoryRow } from '../meshstore/catalog.js'

export type Telemetry = { name: string; namespace?: string }
export type Service = { id: string; repository: string; path: string; workloads: string[]; telemetry: Telemetry[]; clients: string[]; aliases: string[]; declared_in: string }
export type ServiceMap = { services: Service[]; digest: string }
export type Observed = { namespace?: string; name: string; spans: number }

const FILE = '.proofmesh/services.yaml'
const invalid = (message: string): never => { throw new ProofmeshError('INVALID_ARGUMENT', message) }
const lower = (s: string) => s.toLowerCase()

/** The service map of some repositories: the union of each one's own file, which may declare services of any of them. A service declared twice is refused. */
export function loadServiceMap(repos: RepositoryRow[]): ServiceMap {
  const services = new Map<string, Service>()
  for (const repo of repos) {
    let text: string
    try {
      const real = fs.realpathSync(path.join(repo.root, FILE))
      if (path.relative(fs.realpathSync(repo.root), real).split(path.sep)[0] === '..') invalid(`${repo.name}: ${FILE} points outside the registered root`)
      if (fs.statSync(real).size > 1048576) invalid(`${repo.name}: ${FILE} is over 1 MiB`)
      text = fs.readFileSync(real, 'utf8')
    } catch (e) {
      if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) continue
      throw e
    }
    let value: unknown
    try { value = parse(text, { maxAliasCount: 0 }) } catch (e) { return invalid(`${repo.name}: ${FILE}: ${(e as Error).message}`) }
    const problem = check('services/0.1.schema.json', value)
    if (problem) invalid(`${repo.name}: ${FILE}: ${problem}`)
    for (const s of (value as { services: Array<Partial<Service>> }).services) {
      const prior = services.get(s.id!)
      if (prior) invalid(`${s.id} is declared in ${prior.declared_in} and in ${repo.name}: a service is declared once`)
      services.set(s.id!, { id: s.id!, repository: s.repository!, path: s.path ?? '.', workloads: s.workloads ?? [], telemetry: s.telemetry ?? [], clients: s.clients ?? [], aliases: s.aliases ?? [], declared_in: repo.name })
    }
  }
  const sorted = [...services.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
  return { services: sorted, digest: sha256(canonicalJson(sorted)) }
}

/** Every exact name a call can use for the service: its id, the name in it, workloads, telemetry names, clients and aliases. */
const names = (s: Service) => [s.id, s.id.slice(s.id.indexOf('/') + 1), ...s.workloads, ...s.telemetry.map((t) => t.name), ...s.clients, ...s.aliases].map(lower)

/** The services that list this name, compared whole and without case; none when the map does not declare it. */
export function servicesNamed(map: ServiceMap, name: string): Service[] {
  return map.services.filter((s) => names(s).includes(lower(name)))
}

/** The services that declare this OpenTelemetry resource: the same service.name, and the same service.namespace or none on both sides. */
export function servicesEmitting(map: ServiceMap, t: Pick<Observed, 'namespace' | 'name'>): Service[] {
  return map.services.filter((s) => s.telemetry.some((x) => x.name === t.name && (x.namespace ?? '') === (t.namespace ?? '')))
}

export type Finding = { kind: string; detail: string; services: string[] }

/** What is wrong with the declarations themselves: a repository nobody registered, a path that is not there, two services in one place, one name claimed twice. */
export function verifyMap(map: ServiceMap, repos: RepositoryRow[]): Finding[] {
  const out: Finding[] = [], by = new Map(repos.map((r) => [r.name, r]))
  const claims = (kind: string, key: (s: Service) => string[], say: (k: string) => string) => {
    const seen = new Map<string, string[]>()
    for (const s of map.services) for (const k of new Set(key(s))) seen.set(k, [...(seen.get(k) ?? []), s.id])
    for (const [k, ids] of seen) if (ids.length > 1) out.push({ kind, detail: say(k), services: ids })
  }
  for (const s of map.services) {
    const repo = by.get(s.repository)
    if (!repo) { out.push({ kind: 'unknown_repository', detail: `${s.repository} is not a repository in scope`, services: [s.id] }); continue }
    const dir = path.resolve(repo.root, s.path)
    if (path.relative(repo.root, dir).split(path.sep)[0] === '..' || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) out.push({ kind: 'missing_path', detail: `${s.path} is not a directory of ${s.repository}`, services: [s.id] })
  }
  claims('shared_location', (s) => [`${s.repository}:${path.posix.normalize(s.path)}`], (k) => `${k} holds more than one service`)
  claims('telemetry_clash', (s) => s.telemetry.map((t) => `${t.namespace ?? ''}/${t.name}`), (k) => `telemetry ${k} is declared by more than one service`)
  claims('name_clash', (s) => [...s.workloads, ...s.clients, ...s.aliases].map(lower), (k) => `the name ${k} is declared by more than one service`)
  return out
}

export type Mapped = Observed & { service: string; repository: string }
export type TelemetryReport = { mapped: Mapped[]; unknown_service: Observed[]; unmapped: Observed[]; clashes: Array<Observed & { services: string[] }> }

/** Observed telemetry resources against the map. Only an exact declaration maps; `unknown_service*` never does, and a name two services declare is a clash, not a pick. */
export function mapTelemetry(map: ServiceMap, observed: Observed[]): TelemetryReport {
  const r: TelemetryReport = { mapped: [], unknown_service: [], unmapped: [], clashes: [] }
  for (const o of observed) {
    if (o.name === 'unknown_service' || o.name.startsWith('unknown_service:')) { r.unknown_service.push(o); continue }
    const hit = servicesEmitting(map, o)
    if (hit.length === 1) r.mapped.push({ ...o, service: hit[0]!.id, repository: hit[0]!.repository })
    else if (hit.length > 1) r.clashes.push({ ...o, services: hit.map((s) => s.id) })
    else r.unmapped.push(o)
  }
  return r
}
