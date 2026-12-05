import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { LineCounter, parseDocument } from 'yaml'
import { ProofmeshError } from '../core/errors.js'
import { sha256 } from '../core/hash.js'
import { validator } from '../core/schemas.js'
import type { Catalog, RepositoryRow } from '../meshstore/catalog.js'
import { generatedPaths } from './generated-policy.js'
import { isTestPath } from './tests.js'

type Area = string | string[] | { paths?: string[]; modules?: string[] }
type Rule = { name?: string; from?: string; deny?: string[]; allow_only?: string[]; deny_siblings?: boolean; only?: string[]; may_use?: string; include_tests?: boolean; ignore_type_only?: boolean }
type Document = { areas: Record<string, Area>; rules: Rule[] }
type NamedRule = Rule & { name: string; line: number }
type PathGlob = { parts: string[]; sibling: number }
type AreaMatcher = { name: string; paths: PathGlob[]; siblingScope: boolean; modules: Set<string>; line: number }
export type Policy = { hash: string; source: string; rules: NamedRule[]; areas: AreaMatcher[] }
export type PolicyFile = { source: string; document: string }
export const noRules = 'No boundary rules. Add .proofmesh/boundaries.yaml or run proofmesh repo boundaries <repository> <file>.'

function invalid(message: string): never { throw new ProofmeshError('INVALID_ARGUMENT', message) }
export function readPolicyFile(source: string): PolicyFile {
  const stat = fs.statSync(source, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > 1048576) invalid(source + ' must be a regular rules file of at most 1 MiB')
  return { source, document: fs.readFileSync(source, 'utf8') }
}

export function policyFile(catalog: Catalog, repo: RepositoryRow): PolicyFile | undefined {
  const registered = catalog.db.prepare('select source, document from boundary_policy where repository_id=?').get(repo.id) as PolicyFile | undefined
  if (registered) return registered
  const file = path.join(repo.root, '.proofmesh/boundaries.yaml')
  try {
    const real = fs.realpathSync(file)
    if (path.relative(fs.realpathSync(repo.root), real).split(path.sep)[0] === '..') invalid('The repository boundary rules file points outside the registered root')
    return readPolicyFile(real)
  } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw err }
}

// Globs operate on POSIX path components. The first whole-component star also names a sibling group.
function glob(pattern: string, where: string): PathGlob {
  const parts = pattern.split('/')
  if (parts.some(s => !s || s === '..' || s === '.') || /[\\[\]{}\x00-\x1f]/.test(pattern) || parts.some(s => s.includes('**') && s !== '**')) invalid(where + ': invalid path glob ' + pattern)
  return { parts, sibling: parts.indexOf('*') }
}

function matchesSegment(pattern: string, segment: string): boolean {
  const tokens = [...pattern], characters = [...segment]
  let i = 0, j = 0, star = -1, restart = 0
  while (j < characters.length) {
    if (tokens[i] === '*') { star = i++; restart = j }
    else if (tokens[i] === '?' || tokens[i] === characters[j]) { i++; j++ }
    else if (star >= 0) { i = star + 1; j = ++restart }
    else return false
  }
  while (tokens[i] === '*') i++
  return i === tokens.length
}

// Keep each reachable path position once, even when multiple globstars can reach it.
function matchGlob(glob: PathGlob, segments: string[]) {
  let positions = new Map<number, string | undefined>([[0, undefined]])
  for (const [index, part] of glob.parts.entries()) {
    if (part === '**') {
      for (let pos = 0; pos < segments.length; pos++) {
        if (positions.has(pos) && !positions.has(pos + 1)) positions.set(pos + 1, positions.get(pos))
      }
    } else {
      const next = new Map<number, string | undefined>()
      for (const [pos, sibling] of positions) {
        const segment = segments[pos]
        if (segment !== undefined && matchesSegment(part, segment)) next.set(pos + 1, index === glob.sibling ? segment : sibling)
      }
      if (!next.size) return undefined
      positions = next
    }
  }
  if (positions.has(segments.length)) return { sibling: positions.get(segments.length) }
}

export function parsePolicy(file: PolicyFile): Policy {
  const positions = new LineCounter()
  const doc = parseDocument(file.document, { lineCounter: positions, prettyErrors: true })
  if (doc.errors.length || doc.warnings.length) invalid(file.source + ': ' + (doc.errors[0] ?? doc.warnings[0])!.message)
  const where = (keys: Array<string | number>) => {
    for (let i = keys.length; i >= 0; i--) {
      const node = doc.getIn(keys.slice(0, i), true) as { range?: number[] } | undefined
      if (node?.range) return positions.linePos(node.range[0]!).line
    }
    return 1
  }
  let value: Document
  try { value = doc.toJS({ maxAliasCount: 0 }) as Document } catch (e) { return invalid(file.source + ': ' + (e as Error).message) }
  const valid = validator('boundaries/0.1.schema.json')
  if (!valid(value)) {
    const err = valid.errors![0]!, keys = err.instancePath.split('/').slice(1).map(k => k.replace(/~1/g, '/').replace(/~0/g, '~'))
    invalid(file.source + ':' + where(keys) + ': ' + err.instancePath + ' ' + err.message)
  }
  const areas = new Map<string, AreaMatcher>()
  const addArea = (name: string, area: Area, line: number) => {
    const patterns = typeof area === 'string' ? [area] : Array.isArray(area) ? area : area.paths ?? []
    const modules = typeof area === 'object' && !Array.isArray(area) ? area.modules ?? [] : []
    areas.set(name, { name, paths: patterns.map(p => glob(p, file.source + ':' + line)), siblingScope: !modules.length && patterns.length > 0 && patterns.every(p => p.split('/').includes('*')), modules: new Set(modules), line })
  }
  for (const [name, area] of Object.entries(value.areas)) addArea(name, area, where(['areas', name]))
  const names = new Set<string>()
  const rules = value.rules.map((rule, i) => {
    const name = rule.name ?? 'rule-' + (i + 1), line = where(['rules', i])
    const fail = (message: string) => invalid(file.source + ':' + line + ': ' + message)
    if (names.has(name)) fail('duplicate rule ' + name)
    names.add(name)
    if (rule.deny_siblings && rule.from?.endsWith('/*') && !areas.has(rule.from)) addArea(rule.from, rule.from + '/**', line)
    for (const area of [rule.from, ...(rule.deny ?? []), ...(rule.allow_only ?? []), ...(rule.only ?? [])]) if (area && !areas.has(area)) fail('unknown area ' + area)
    if (rule.deny_siblings && !areas.get(rule.from!)!.siblingScope) fail('deny_siblings requires an area glob with a * path component')
    return { ...rule, name, line }
  })
  return { hash: sha256(file.document), source: file.source, areas: [...areas.values()], rules }
}

export function boundaryAreas(policy: Policy, db: Database.Database) {
  const owners = new Map<string, Set<string>>()
  if (policy.areas.some(a => a.modules.size)) {
    const rows = db.prepare(`select f.path, p.name, p.stable_key from edge e join symbol p on p.id=e.src and p.kind='project'
      join symbol m on m.id=e.dst and m.kind='module' join file f on f.id=m.file_id where e.type='contains'`).iterate() as Iterable<{ path: string; name: string; stable_key: string }>
    for (const r of rows) {
      const set = owners.get(r.path) ?? new Set<string>()
      owners.set(r.path, set.add(r.name).add(r.stable_key))
    }
  }
  type Membership = { name: string; sibling?: string }
  const cache = new Map<string, Membership | null>()
  const areaOf = (file: string) => {
    if (cache.has(file)) return cache.get(file)
    let membership: Membership | null = null
    const segments = file.split('/')
    for (const area of policy.areas) {
      const match = area.paths.map(glob => matchGlob(glob, segments)).find(Boolean)
      if (!match && ![...(owners.get(file) ?? [])].some(m => area.modules.has(m))) continue
      if (membership) invalid(policy.source + ':' + area.line + ': ' + file + ' belongs to both ' + membership.name + ' and ' + area.name)
      membership = { name: area.name, sibling: match?.sibling }
    }
    cache.set(file, membership)
    return membership
  }
  for (const row of db.prepare('select path from file').iterate() as Iterable<{ path: string }>) areaOf(row.path)
  const generated = generatedPaths(db), testPaths = new Map<string, boolean>()
  // A check asks of millions of relationships between far fewer files (#1078).
  const testPath = (file: string) => { let t = testPaths.get(file); if (t === undefined) testPaths.set(file, t = isTestPath(file)); return t }
  const siblings = policy.rules.some(r => r.deny_siblings)
  const denied = (from: string, to: string, test = false, typeOnly = false) => {
    const a = areaOf(from), b = to.startsWith('package:') ? null : areaOf(to)
    if (generated.has(from) || generated.has(to)) return []
    const testing = test || testPath(from) || testPath(to)
    return policy.rules.filter(r => {
      if ((testing && !r.include_tests) || (typeOnly && r.ignore_type_only)) return false
      if (r.may_use) return to === r.may_use && !(a && r.only!.includes(a.name))
      if (!a || a.name !== r.from) return false
      if (r.deny_siblings) return b?.name === a.name && b.sibling !== a.sibling
      if (r.allow_only) return !b || !r.allow_only.includes(b.name)
      return !!b && r.deny!.includes(b.name)
    })
  }
  // Files of one class get the same rules from `denied` at either end: their area, sibling where a rule compares them, test path and generated
  // (and the path itself where it reads as a package's).
  const classOf = (file: string) => { const a = areaOf(file); return JSON.stringify([a?.name ?? null, siblings ? a?.sibling ?? null : null, testPath(file), generated.has(file), file.startsWith('package:') ? file : null]) }
  return Object.assign(denied, { classOf })
}
