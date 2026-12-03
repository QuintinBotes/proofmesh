// #886: which paths of a repository are indexed. A person sets include and exclude globs with `proofmesh repo config` or in
// `.proofmesh/config`; discovery applies them, records what they leave out as excluded files, and the snapshot's identity holds them.
import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import { ProofmeshError } from '../core/errors.js'

export type Scope = { include: string[]; exclude: string[] }
export const SCOPE_FILE = '.proofmesh/config'
const KEPT_DIRS = new Set(['.proofmesh', '.github'])
export const NO_SCOPE: Scope = { include: [], exclude: [] }
export const isScoped = (s: Scope | undefined): s is Scope => !!s && (s.include.length > 0 || s.exclude.length > 0)

const bad = (where: string, why: string): never => { throw new ProofmeshError('INVALID_ARGUMENT', `${where}: ${why}`) }

/** A glob as written, made canonical: no leading `./` or `/`, no trailing `/`. Only `*`, `**` and `?` are wildcards. */
function canonical(glob: unknown, where: string): string {
  if (typeof glob !== 'string') return bad(where, `a glob is a string, not ${JSON.stringify(glob)}`)
  const g = glob.trim().replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '')
  if (!g || g.split('/').some((s) => !s || s === '.' || s === '..')) return bad(where, `invalid path glob ${JSON.stringify(glob)}`)
  if (/[[\]{}!\\]/.test(g)) return bad(where, `${JSON.stringify(glob)} uses character classes, braces, negation or an escape: only *, ** and ? are wildcards; list each path as a glob of its own`)
  if (g.split('/').some((s) => s.includes('**') && s !== '**')) return bad(where, `${JSON.stringify(glob)}: ** must be a whole path segment`)
  return g
}

/** The scope as stored and recorded: each glob canonical, in the order written, none twice. */
export function normalizeScope(s: { include?: unknown; exclude?: unknown }, where: string): Scope {
  const list = (v: unknown, key: string) => {
    if (v === undefined || v === null) return []
    if (!Array.isArray(v)) return bad(where, `${key} is a list of globs`)
    return [...new Set(v.map((g) => canonical(g, `${where} ${key}`)))]
  }
  return { include: list(s.include, 'include'), exclude: list(s.exclude, 'exclude') }
}

/** The scope a repository's `.proofmesh/config` declares; none when there is no such file. */
export function scopeFile(root: string): Scope | undefined {
  let text: string
  try { text = fs.readFileSync(path.join(root, SCOPE_FILE), 'utf8') } catch { return undefined }
  let doc: unknown
  try { doc = parse(text) } catch (e) { return bad(SCOPE_FILE, `not valid YAML (${(e as Error).message.split('\n')[0]})`) }
  if (doc === null || doc === undefined) return undefined
  if (typeof doc !== 'object' || Array.isArray(doc)) return bad(SCOPE_FILE, 'expected a mapping with include and exclude lists')
  const unknown = Object.keys(doc).filter((k) => k !== 'include' && k !== 'exclude')
  if (unknown.length) return bad(SCOPE_FILE, `unknown key ${unknown.join(', ')}; the file takes include and exclude`)
  return normalizeScope(doc as Record<string, unknown>, SCOPE_FILE)
}

/** What applies to a repository's tree: the scope a person stored with `repo config`, else the tree's own `.proofmesh/config`. */
export const effectiveScope = (root: string, stored: Scope | undefined): Scope => (isScoped(stored) ? stored : scopeFile(root) ?? NO_SCOPE)

const segmentRe = (seg: string) => new RegExp(`^${seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`)
/** A glob as path segments. An exclude without a `/` names a file or directory at any depth, as in .gitignore; an include always starts at the root. */
type Glob = Array<'**' | RegExp>
const compile = (g: string, anywhere: boolean): Glob => (anywhere && !g.includes('/') ? `**/${g}` : g).split('/').map((s) => (s === '**' ? '**' : segmentRe(s)))

/** Whether the glob matches the segments whole; `**` takes any number of segments, none included. */
function matches(g: Glob, p: string[], gi = 0, pi = 0): boolean {
  if (gi === g.length) return pi === p.length
  const s = g[gi]!
  if (s === '**') { for (let k = pi; k <= p.length; k++) if (matches(g, p, gi + 1, k)) return true; return false }
  return pi < p.length && s.test(p[pi]!) && matches(g, p, gi + 1, pi + 1)
}
/** Whether the glob matches the path or a directory above it: a glob that names a directory takes everything inside. */
const within = (g: Glob, p: string[]) => { for (let k = 1; k <= p.length; k++) if (matches(g, p.slice(0, k))) return true; return false }
/** Whether a directory can hold a path the glob matches: false only when no path below it can. */
function mayHold(g: Glob, dir: string[]): boolean {
  for (let i = 0; i < Math.min(g.length, dir.length); i++) { const s = g[i]!; if (s === '**') return true; if (!s.test(dir[i]!)) return false }
  return true
}

/** The rule a path falls out of scope by: `config:exclude`, or `config:include` when includes are named and none reaches it. */
export class PathScope {
  private readonly include: Glob[]
  private readonly exclude: Glob[]
  constructor(readonly scope: Scope) { this.include = scope.include.map((g) => compile(g, false)); this.exclude = scope.exclude.map((g) => compile(g, true)) }
  get active(): boolean { return this.include.length + this.exclude.length > 0 }
  /** A file: out when an exclude names it or a directory above it, or when includes exist and none does. */
  file(rel: string): 'config:exclude' | 'config:include' | undefined {
    const p = rel.split('/')
    if (this.exclude.some((g) => within(g, p))) return 'config:exclude'
    return this.include.length && !this.include.some((g) => within(g, p)) ? 'config:include' : undefined
  }
  /** A directory: out as a whole, never read, when an exclude names it or no include can reach anything inside it. */
  dir(rel: string): 'config:exclude' | 'config:include' | undefined {
    const p = rel.split('/')
    if (this.exclude.some((g) => within(g, p))) return 'config:exclude'
    // The folders of the service map, the scope file and CODEOWNERS are read whatever the includes, as their files are (see classify).
    return this.include.length && !KEPT_DIRS.has(rel) && !this.include.some((g) => within(g, p) || mayHold(g, p)) ? 'config:include' : undefined
  }
}

/** The sentence every answer from a scoped snapshot carries (#886). */
export function scopeLimitation(s: Scope): string {
  const list = (g: string[]) => g.join(', ')
  const rules = [s.include.length ? `include ${list(s.include)}` : '', s.exclude.length ? `exclude ${list(s.exclude)}` : ''].filter(Boolean).join('; ')
  return `Scoped index (${rules}): paths outside it were not read and are counted as excluded (config:include, config:exclude), so a caller, importer, test or reference in them is not seen and "none" never covers them.`
}
