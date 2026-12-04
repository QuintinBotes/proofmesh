// What every language's rules share: the model they read and the three outcomes a row can take (FR171 to FR176).
import type { AnalyzeResponse } from '../../core/generated.js'

/** The most candidates one site lists; the count of the rest is `detail.more`. */
export const CAP = 5

export type Rel = AnalyzeResponse['relationships'][number]
export type Sym = { producer: string; local_id: string; path: string; kind: string; name: string; qualified_name: string; start: number; end: number }
export type Project = { id: string; name: string; manifest: string; dir: string; eco: 'go' | 'maven' | 'gradle' | 'cargo' | 'composer' | 'gem' | 'npm' }
export type Item<P> = { rel: Rel; producer: P }

/** What every language's rules read: symbols, the module graph and file text. */
export type Model = {
  symbols: Sym[]
  /** The module of a file in an ecosystem, if the build graph put it in one. */
  projectOf: (file: string, eco: Array<Project['eco']>) => Project | undefined
  /** A module sees itself and the modules it declares a direct, resolved dependency on for the file's sources (FR172): a test-scope dependency only for test sources (a path the ecosystem names, or `test` set by a rule that reads the code), a runtime one for none. Files in no module see each other. */
  sees: (from: Project | undefined, to: Project | undefined, file: string, test?: boolean) => boolean
  /** Whether a module declares any dependency of this name, in any scope, inside the repository or not. */
  declares: (from: Project | undefined, name: string) => boolean
  read: (file: string) => Buffer | undefined
  /** Whether the file is flagged generated (FR405's flag). */
  generated: (file: string) => boolean
  /** Composer's PSR-4 map: a namespace prefix and the directory, relative to the repository, its classes are in. */
  autoload: Array<{ project: Project; prefix: string; dir: string }>
}

/** The rows' own words, kept, plus what this pass adds. */
const withDetail = (rel: Rel, extra: Record<string, string>): Rel['detail'] => ({ ...(rel.detail ?? {}), ...extra })

/** The row, bound to its targets: one is a candidate, several are ambiguous with the first CAP of them (all of them with `all`, for a Go package import, whose files are one answer). The rule is on the row, and the row reads as inferred through its resolution (FR171, FR188). */
export function bind(rel: Rel, targets: Sym[], rule: string, how: { ambiguous?: boolean; all?: boolean; nonVirtual?: boolean } = {}): Rel {
  const seen = [...new Map(targets.map((t) => [t.local_id, t])).values()]
  const { reason: _reason, ...rest } = rel
  const cap = how.all ? seen.length : CAP, detail = withDetail(rel, { rule, ...(how.nonVirtual ? { non_virtual: 'true' } : {}), ...(seen.length > cap ? { more: String(seen.length - cap) } : {}) })
  return { ...rest, resolution: seen.length === 1 && !how.ambiguous ? 'candidate' : 'ambiguous', candidates: seen.slice(0, cap).map((t) => t.local_id), detail }
}

/** Adds a symbol to the list a map holds under a key. */
export const group = (map: Map<string, Sym[]>, k: string, s: Sym) => { const list = map.get(k); if (list) list.push(s); else map.set(k, [s]) }

/** The row, left unresolved with a reason that says why no rule binds it. */
export const unresolved = (rel: Rel, reason: NonNullable<Rel['reason']>, extra: Record<string, string> = {}): Rel => {
  const { candidates: _c, target: _t, ...rest } = rel
  return { ...rest, resolution: 'unresolved', reason, detail: withDetail(rel, extra) }
}

/** A name only a module the source does not depend on holds (FR172). */
export const undeclared = (rel: Rel, projects: Project[]): Rel => {
  const names = [...new Set(projects.map((p) => p.name))].sort().join(', ')
  return unresolved(rel, 'dependency_missing', { undeclared: names, packages: names })
}


/** The callee expression of a call, as written before its last argument list: `x.draw` of `x.draw(1)`, `a::f` of `a::f::<T>(2)`, the
 * receiver kept, the generic arguments dropped; undefined when the text does not end in an argument list (a macro, a broken file). */
export function calleeText(call: string): string | undefined {
  const t = call.trimEnd()
  if (!t.endsWith(')')) return undefined
  let i = t.length - 1
  for (let depth = 0; i >= 0; i--) { if (t[i] === ')') depth++; else if (t[i] === '(' && --depth === 0) break }
  let head = t.slice(0, Math.max(i, 0)).trimEnd()
  // Generic arguments at the end: `f::<T>` and `f<T>`.
  if (head.endsWith('>')) {
    let j = head.length - 1
    for (let depth = 0; j >= 0; j--) { if (head[j] === '>') depth++; else if (head[j] === '<' && --depth === 0) break }
    head = head.slice(0, Math.max(j, 0)).replace(/::\s*$/, '').trimEnd()
  }
  return i > 0 ? head : undefined
}

/** How a call names its callee: bare, through a path (`a::f`), or on a receiver (`x.f`, `p->f`), with the receiver as written. */
export function callForm(call: string, callee: string): { form: 'bare' | 'path' | 'member'; before: string } | undefined {
  const head = calleeText(call)
  if (!head?.endsWith(callee) || /[\w$]/.test(head.slice(-callee.length - 1, -callee.length))) return undefined
  const before = head.slice(0, -callee.length).trimEnd()
  if (before.endsWith('.')) return { form: 'member', before: before.slice(0, -1).trim() }
  if (before.endsWith('->')) return { form: 'member', before: before.slice(0, -2).trim() }
  if (before.endsWith('::')) return { form: 'path', before: before.slice(0, -2).trim() }
  return { form: 'bare', before }
}

/** Where a method's name is in its declaration's text, and the parameter types it writes, from `select(int a, List<String> b)`: `int` and `List<String>`. */
export function signatureOf(head: string, name: string, kotlin: boolean): { name: number; types: string[] } | undefined {
  const m = new RegExp(`(^|[^\\w$])${name.replace(/[.*+?^${}()|[\]\\$]/g, '\\$&')}\\s*\\(`).exec(head)
  if (!m) return undefined
  const params: string[] = []
  let depth = 0, from = m.index + m[0].length
  for (let i = from; i < head.length; i++) {
    const c = head[i]!
    if (c === '"' || c === "'") { for (i++; i < head.length && head[i] !== c; i++) if (head[i] === '\\') i++; continue }
    if (c === '>' && head[i - 1] === '-') continue
    if (c === ')' && depth === 0) { if (head.slice(from, i).trim()) params.push(head.slice(from, i)); return { name: m.index + m[1]!.length, types: params.map((p) => typeOf(p, kotlin)) } }
    if ('(<[{'.includes(c)) depth++
    else if (')>]}'.includes(c)) depth = Math.max(0, depth - 1)
    else if (c === ',' && depth === 0) { params.push(head.slice(from, i)); from = i + 1 }
  }
  return undefined
}
/** A parameter's type as written, blanks dropped: Java's is what precedes the name, Kotlin's what follows the colon, before a default. */
function typeOf(param: string, kotlin: boolean): string {
  const p = param.replace(/@[\w.:]+(\([^)]*\))?/g, ' ').replace(/\b(final|vararg|noinline|crossinline)\s/g, ' ').trim()
  const type = kotlin ? /^[^:]*:\s*([^=]*)/s.exec(p)?.[1] ?? p : /^(.*?)\s*[\w$]+\s*(\[\])*$/s.exec(p)?.[1] ?? p
  return type.replace(/\s+/g, '')
}

/** Whether a base's parameter type may be the override's: equal with the type arguments left out, or a bare type variable (`T`, `E`, `K2`) the override fills in. shortcut: a type variable is a one or two character capital, so `Elem` is taken for a type; when one matters read the declared type parameters. */
const alike = (base: string, over: string) => {
  const bare = (t: string) => t.replace(/<.*>/s, '')
  return bare(base) === bare(over) || /^[A-Z][A-Z0-9]?(\[\]|\.\.\.|\?)*$/.test(bare(base))
}

/** The line of a byte offset of a file. */
export const lineOf = (buf: Buffer) => {
  const starts = [0]
  for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10, i + 1)) starts.push(i + 1)
  return (at: number) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= at) lo = mid; else hi = mid - 1 } return lo + 1 }
}

/**
 * `overrides` rows (FR8730): a method gets one to the method of its name in each branch of its type's supertypes that first declares one
 * with the parameters it writes (the same types as written, or where a generic base writes `T` the override writes `String`). The match is by name, so the row is `resolved` for the walks that follow dispatch and marked `inferred`.
 */
export function overrideRows(m: Model, added: Rel[], o: { rule: string; kotlin: boolean; methods: Sym[]; owner: (s: Sym) => Sym | undefined; supers: (t: Sym) => Sym[]; members: (t: Sym) => Sym[]; may: (child: Sym, target: Sym) => boolean }): void {
  const lines = new Map<string, (at: number) => number>()
  const header = (s: Sym) => { const buf = m.read(s.path); return buf ? buf.subarray(s.start, Math.min(s.end, buf.length, s.start + 4096)).toString('utf8') : undefined }
  for (const child of [...o.methods].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start))) {
    const owner = o.owner(child), mine = header(child), sig = mine === undefined ? undefined : signatureOf(mine, child.name, o.kotlin)
    if (!owner || !mine || !sig) continue
    const targets: Sym[] = []
    const climb = (type: Sym, seen: Set<Sym>) => {
      for (const up of o.supers(type)) {
        if (seen.has(up)) continue
        seen.add(up)
        const own = o.members(up).filter((s) => s.name === child.name && o.may(child, s)).map((s) => ({ s, types: signatureOf(header(s) ?? '', s.name, o.kotlin)?.types })).filter((x) => x.types?.length === sig.types.length)
        const same = own.filter((x) => x.types!.every((t, i) => t === sig.types[i])), like = own.filter((x) => x.types!.every((t, i) => alike(t, sig.types[i]!)))
        if (!like.length) { climb(up, seen); continue }
        targets.push(...(same.length ? same : like).map((x) => x.s))
      }
    }
    climb(owner, new Set([owner]))
    if (!targets.length) continue
    let line = lines.get(child.path)
    if (!line) { line = lineOf(m.read(child.path)!); lines.set(child.path, line) }
    const start = child.start + Buffer.byteLength(mine.slice(0, sig.name)), end = start + Buffer.byteLength(child.name)
    for (const target of new Set(targets)) added.push({ type: 'overrides', origin: 'syntax', source: { symbol: child.local_id }, site: { path: child.path, range: { start_byte: start, end_byte: end, start_line: line(start), end_line: line(start) } }, resolution: 'resolved', target: { symbol: target.local_id }, detail: { rule: o.rule, inferred: 'name_match' } })
  }
}
