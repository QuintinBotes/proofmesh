import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { basisOf, type Basis } from './basis.js'
import { blank } from './rename.js'

// get_definitions_at (#264, FR2360 to FR2365): what the name written at a position refers to, from the sites the snapshot already holds.
// Every site is an evidence row of an assertion, so a further site of a folded reference (protocol 1.3) answers as its first does (FR2363).

export type Target = { id: string; key: string; name: string; qualified_name: string; kind: string; path: string; line: number; column?: number; declaration_evidence_id?: string }
export type NameSite = {
  line: number; column: number; name: string; relationships: string[]; evidence_ids: string[]; resolution: string; basis?: Basis
  target?: Target; external?: { module: string; name: string }; candidates?: Target[]; reason?: string
}
/** A site with where its name is, in characters of the file's text; `whole` when the name is the site itself, as a route string is. */
type Located = NameSite & { start: number; end: number; whole: boolean; group: string }

type Row = { evidence_id: string; start_byte: number; end_byte: number; id: string; type: string; origin: string; resolution: string; reason: string | null; detail: string | null; target_kind: string | null; target_id: string | null; source_kind: string | null }
type Sym = { id: string; key: string; name: string; qualified_name: string; kind: string; path: string; file_id: string; start_byte: number; end_byte: number; start_line: number; hash: string | null }

const SYM_SQL = 'select s.id, s.stable_key as key, s.name, s.qualified_name, s.kind, f.path, s.file_id, s.start_byte, s.end_byte, s.start_line, f.content_hash as hash from symbol s join file f on f.id = s.file_id'
/** Origins that bind a name in code; another origin's site is a seam whose name is the site itself, such as a route string. */
const CODE = new Set(['semantic_resolver', 'syntax'])
/** Heritage a member records at its own declaration (an override, an implementation): the name there declares, it does not use. */
const DECLARING = new Set(['overrides', 'implements', 'inherits'])
const MEMBER = new Set(['method', 'property', 'field', 'function', 'constructor', 'variable'])
const identifier = /^[\p{L}_$][\p{L}\p{N}_$]*$/u
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const word = (n: string) => new RegExp(`(?<![\\p{L}\\p{N}_$])${esc(n)}(?![\\p{L}\\p{N}_$])`, 'u')

/** A file's text with its lines, and byte offsets as character offsets (UTF-8 evidence ranges, UTF-16 columns). */
class Text {
  readonly text: string
  readonly starts: number[] = [0]
  private readonly map: Int32Array | null
  constructor(buf: Buffer) {
    this.text = buf.toString('utf8')
    for (let i = 0; i < this.text.length; i++) if (this.text[i] === '\n') this.starts.push(i + 1)
    if (buf.length === this.text.length) { this.map = null; return }
    this.map = new Int32Array(buf.length + 1)
    let b = 0
    for (let c = 0; c < this.text.length; c++) {
      const cp = this.text.codePointAt(c)!, n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
      for (let k = 0; k < n; k++) this.map[b + k] = c
      b += n
      if (cp >= 0x10000) c++
    }
    this.map[buf.length] = this.text.length
  }
  char(byte: number): number { return this.map ? this.map[Math.min(byte, this.map.length - 1)]! : byte }
  /** 1-based line and column of a character offset. */
  at(c: number): { line: number; column: number } {
    let lo = 0, hi = this.starts.length - 1
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.starts[mid]! <= c) lo = mid; else hi = mid - 1 }
    return { line: lo + 1, column: c - this.starts[lo]! + 1 }
  }
  get lines(): number { return this.text.endsWith('\n') ? this.starts.length - 1 : this.starts.length }
}

/** The sites of one call, with the snapshot reads they share. */
export class Definitions {
  private readonly texts = new Map<string, Text | null>()
  private readonly files = new Map<string, Located[]>()
  private readonly navigation?: Database.Statement
  private readonly locals?: Database.Statement
  private readonly sym: Database.Statement
  private readonly targets = new Map<string, Target>()
  private readonly declared = new Map<Target, Sym>()
  constructor(private readonly db: Database.Database, private readonly store: EvidenceStore) {
    if (db.prepare("select 1 from sqlite_master where type='table' and name='local_use'").get()) {
      this.locals = db.prepare(`select u.start_byte, e.end_byte, u.evidence_id, b.name, b.kind, b.stable_key,
          b.declaration_byte, b.evidence_id as declaration_id, f.path
        from local_use u join local_binding b using (file_id,declaration_byte)
        join evidence e on e.id=u.evidence_id join file f on f.id=u.file_id
        where u.file_id=? and u.line=? order by u.start_byte`)
    }
    if (db.prepare("select 1 from sqlite_master where type='table' and name='navigation_use'").get()) {
      this.navigation = db.prepare(`select u.start_byte, site.end_byte, u.evidence_id, d.stable_key, d.name, d.kind,
          d.symbol_id, d.evidence_id as declaration_id, decl.start_byte as declaration_byte, decl.object_hash, f.path
        from navigation_use u join navigation_declaration d using (extractor,stable_key)
        join evidence site on site.id=u.evidence_id join evidence decl on decl.id=d.evidence_id join file f on f.id=decl.file_id
        where u.file_id=? and u.line=? order by u.start_byte`)
    }
    this.sym = db.prepare(`${SYM_SQL} where s.id = ?`)
  }

  private text(hash: string | null): Text | null {
    if (!hash) return null
    if (!this.texts.has(hash)) { const b = this.store.verify(hash).content; this.texts.set(hash, b ? new Text(b) : null) }
    return this.texts.get(hash)!
  }

  /** A symbol as an answer names it; its line is read only for an answered site, by `line`. */
  private target(id: string): Target | undefined {
    if (this.targets.has(id)) return this.targets.get(id)
    const s = this.sym.get(id) as Sym | undefined
    if (!s) return undefined
    const out: Target = { id: s.id, key: s.key, name: s.name, qualified_name: s.qualified_name, kind: s.kind, path: s.path, line: s.kind === 'module' ? 1 : s.start_line }
    this.targets.set(id, out)
    if (s.kind !== 'module') this.declared.set(out, s)
    return out
  }

  /** The line of a symbol's name in its declaration, not of a decorator or modifier before it; line 1 for a file's module. */
  private line(target: Target): Target {
    const s = this.declared.get(target)
    if (!s) return target
    this.declared.delete(target)
    const t = this.text(s.hash)
    if (t) {
      const from = t.char(s.start_byte), m = word(s.name).exec(blank(t.text.slice(from, t.char(s.end_byte))))
      if (target.kind === 'property' && /^['"]/.test(t.text[from] ?? '')) Object.assign(target, t.at(from + 1))
      else if (m) Object.assign(target, target.kind === 'property' ? t.at(from + m.index) : { line: t.at(from + m.index).line })
    }
    return target
  }

  /** The sites a position names: on its line, under its column when given, written as `name` when given. */
  at(file: { id: string; hash: string }, line: number, column?: number, name?: string): NameSite[] {
    let on = this.sites(file, line).filter((s) => s.line === line && (name === undefined || (s.whole ? s.name.includes(name) : s.name === name)))
    if (column !== undefined) {
      const c = (s: Located) => column >= s.column && column < s.column + (s.end - s.start)
      // The narrowest name under the column: a seam's whole site only where no name of code is.
      const named = on.filter((s) => !s.whole && c(s))
      on = named.length ? named : on.filter((s) => s.whole && c(s))
    }
    return on.map(({ start: _s, end: _e, whole: _w, group: _g, ...s }) => {
      if (s.target) this.line(s.target)
      for (const c of s.candidates ?? []) this.line(c)
      return s
    })
  }

  lines(hash: string): number | undefined {
    return this.text(hash)?.lines
  }

  private moduleOf(fileId: string): string | undefined {
    return (this.db.prepare("select id from symbol where file_id = ? and kind = 'module' order by id limit 1").get(fileId) as { id: string } | undefined)?.id
  }

  private candidates(row: Row): Target[] | undefined {
    if (row.resolution !== 'candidate' && row.resolution !== 'ambiguous') return
    const ids = this.db.prepare('select symbol_id from assertion_candidate where assertion_id = ? order by rank, symbol_id').pluck().all(row.id) as string[]
    return ids.flatMap(id => this.target(id) ?? [])
  }

  /** Relationship sites intersecting the requested line, located by the spelling at each evidence span. */
  private sites(file: { id: string; hash: string }, line: number): Located[] {
    const cacheKey = `${file.id}:${line}`
    const known = this.files.get(cacheKey)
    if (known) return known
    const t = this.text(file.hash)
    const out: Located[] = []
    if (!t) return out
    // A seam's evidence can be in a different file from its source symbol. Restrict the
    // evidence first, including repeated sites of folded references in older snapshots.
    const rows = this.db.prepare(`with sites as materialized (
      select id,start_byte,end_byte from evidence where file_id = ? and ? between start_line and end_line)
      select e.id as evidence_id, e.start_byte, e.end_byte, a.id, a.type, a.origin, a.resolution, a.reason, a.detail,
             a.target_kind, a.target_id, s.kind as source_kind
      from assertion_evidence ae cross join sites e on e.id = ae.evidence_id
      cross join assertion a on a.id = ae.assertion_id left join symbol s on s.id = a.source_id
      where a.type in ('calls','references','imports','inherits','implements','renders','dispatches_to','injects','registered_as','handles','exposes','maps_to','reads_config','evaluates_flag','publishes','consumes','sends_to','listens_on','runs','uses_hook','provides_context','uses_context') order by a.id`).all(file.id, line) as Row[]
    const external = this.db.prepare('select module, name from external_symbol where id = ?')
    const imports: Row[] = []
    const lexicalSpans = new Map<number, number>()
    if (this.locals) {
      type Local = { start_byte: number; end_byte: number; evidence_id: string; name: string; kind: string; stable_key: string; declaration_byte: number; declaration_id: string; path: string }
      for (const local of this.locals.iterate(file.id, line) as Iterable<Local>) {
        lexicalSpans.set(local.start_byte, local.end_byte)
        const start = t.char(local.start_byte), end = t.char(local.end_byte)
        const target = { ...t.at(t.char(local.declaration_byte)), path: local.path, name: local.name, qualified_name: local.name,
          kind: local.kind, id: local.declaration_id, key: local.stable_key }
        out.push({ ...t.at(start), name: t.text.slice(start, end), relationships: ['references'], resolution: 'resolved', basis: 'observed',
          evidence_ids: [local.evidence_id], target, start, end, whole: false, group: `${start}|${target.id}` })
      }
    }
    if (this.navigation) {
      type Navigation = { start_byte: number; end_byte: number; evidence_id: string; stable_key: string; name: string; kind: string;
        symbol_id: string | null; declaration_id: string; declaration_byte: number; object_hash: string; path: string }
      for (const nav of this.navigation.iterate(file.id, line) as Iterable<Navigation>) {
        const text = this.text(nav.object_hash)
        if (!text) continue
        const start = t.char(nav.start_byte), end = t.char(nav.end_byte)
        const symbol = nav.symbol_id ? this.target(nav.symbol_id) : undefined
        const target = { ...(symbol ?? { id: nav.declaration_id, key: nav.stable_key, name: nav.name, kind: nav.kind, qualified_name: nav.name }),
          path: nav.path, ...text.at(text.char(nav.declaration_byte)), declaration_evidence_id: nav.declaration_id }
        out.push({ ...t.at(start), name: t.text.slice(start, end), relationships: ['references'], resolution: 'resolved', basis: 'observed',
          evidence_ids: [nav.evidence_id], target, start, end, whole: false, group: `${start}|${target.id}` })
      }
    }
    for (const r of rows) {
      if (r.type === 'imports') { imports.push(r); continue }
      if (DECLARING.has(r.type) && MEMBER.has(r.source_kind ?? '')) continue
      const detail = r.detail ? (JSON.parse(r.detail) as Record<string, string>) : null
      // A destructured value can also point to its original member for relationship traversal.
      // At that exact use the lexical declaration wins. A shorthand key's separate write still answers.
      if (r.type === 'references' && r.origin === 'semantic_resolver' && r.target_kind === 'symbol' &&
          lexicalSpans.get(r.start_byte) === r.end_byte && !detail?.access && detail?.use?.split(',').includes('value')) continue
      const from = t.char(r.start_byte), to = t.char(r.end_byte)
      let target = r.target_kind === 'symbol' && r.target_id ? this.target(r.target_id) : r.target_kind === 'file' && r.target_id ? this.target(this.moduleOf(r.target_id) ?? '') : undefined
      let cands = this.candidates(r)
      let resolution = r.resolution
      // The syntax tier binds by name, so what it resolved is a candidate, never one resolved target (FR2365).
      if (r.origin === 'syntax' && target) { cands = [target]; target = undefined; resolution = 'candidate' }
      const ext = r.target_kind === 'external' && r.target_id ? (external.get(r.target_id) as { module: string; name: string } | undefined) : undefined
      let evidence = r.evidence_id
      if (r.type === 'calls' && target && detail?.overload_declaration && detail.overload_use) {
        const decl = this.db.prepare('select e.start_byte, e.object_hash from evidence e join file f on f.id=e.file_id where e.id=? and f.path=?').get(detail.overload_declaration, target.path) as { start_byte: number; object_hash: string } | undefined
        const text = decl && this.text(decl.object_hash)
        if (decl && text) {
          target = { ...target, ...text.at(text.char(decl.start_byte)), declaration_evidence_id: detail.overload_declaration }
          evidence = detail.overload_use
        }
      }
      const name = target?.kind === 'module' ? undefined : target?.name ?? ext?.name ?? detail?.callee ?? detail?.name ?? cands?.[0]?.name
      const span = blankFor(r, t.text.slice(from, to))
      let whole = false, start = from, end = to
      if (r.type === 'calls') {
        const lo = Number(detail?.callee_start), hi = Number(detail?.callee_end)
        if (Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && r.start_byte <= lo && lo < hi && hi <= r.end_byte) {
          start = t.char(lo)
          end = t.char(hi)
        } else if (!identifier.test(span)) {
          // Earlier snapshots cite the whole invocation. Only a simple call head identifies a name reliably.
          const match = /^(?:new\s+)?(?:[\p{L}_$][\p{L}\p{N}_$]*\s*\.\s*)*([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/u.exec(span)
          if (!match || /\)\s*(?:\?\.)?\s*[.(]/.test(span)) continue
          start = from + match[0].lastIndexOf(match[1]!)
          end = start + match[1]!.length
        }
      } else if (r.type === 'references' && identifier.test(span)) {
        // Repeated evidence and aliases cite the exact identifier even when its spelling differs from the target.
      } else if (r.type === 'references' && detail?.use?.split(',').some(use => use === 'property_key' || use === 'element_access') && /^["']/.test(t.text.slice(from, from + 1))) {
        // The adapter gives the whole literal. Select its written key, including any source escapes.
        start = from + 1
        end = to - 1
      } else {
        const found = name && word(name).exec(span)
        if (found) {
          start = from + found.index
          end = start + found[0].length
        } else if (!CODE.has(r.origin)) {
          const strings = [...span.matchAll(/(["'`])((?:\\.|(?!\1)[^\r\n])*)\1/gu)]
          const lit = strings.length === 1 ? strings[0] : strings.find(m => m[2] && detail?.endpoint?.includes(m[2]))
          if (!lit) continue
          whole = true
          start = from + lit.index!
          end = start + lit[0].length
        } else continue
      }
      const written = t.text.slice(start, end)
      const basis = r.origin === 'syntax' && resolution !== 'unresolved' ? 'inferred' : basisOf(r)
      const group = `${start}|${target?.id ?? ext?.name ?? cands?.map((c) => c.id).join(',') ?? `${resolution}:${r.reason}`}`
      out.push({ ...t.at(start), name: written, relationships: [r.type], evidence_ids: [evidence], resolution, ...(basis ? { basis } : {}), ...(target ? { target } : {}), ...(ext ? { external: ext } : {}), ...(cands ? { candidates: cands } : {}), ...(r.reason ? { reason: r.reason } : {}), start, end, whole, group })
    }
    for (const r of imports) out.push(...this.importSites(r, t))
    const merged = merge(out)
    this.files.set(cacheKey, merged)
    return merged
  }

  /** The compiler's import bindings and the module specifier are distinct navigation sites. */
  private importSites(r: Row, t: Text): Located[] {
    const from = t.char(r.start_byte), raw = t.text.slice(from, t.char(r.end_byte))
    const module = r.target_kind === 'file' && r.target_id ? this.moduleOf(r.target_id) : undefined
    const mod = module ? this.target(module) : undefined
    const basis = basisOf(r), detail = r.detail && JSON.parse(r.detail)
    const out: Located[] = []
    const encoded = detail?.[`definition_bindings_${r.start_byte}`]
    let anchors: unknown = []
    if (encoded) {
      try { anchors = JSON.parse(encoded) } catch { return out }
    } else {
      // On older snapshots, or other adapters, a single quoted module path can still be located.
      const literals = [...raw.matchAll(/(['"])((?:[^'"\\\n]|\\.)*)\1/g)]
      const lit = literals.length === 1 ? literals[0] : literals.find(m => m[2] === detail?.module)
      const moduleName = typeof detail?.module === 'string' ? detail.module : undefined
      const match = lit ?? (moduleName ? word(moduleName).exec(raw) : null)
      if (match) {
        const bytes = Buffer.byteLength(raw.slice(0, match.index))
        anchors = [[r.start_byte + bytes, r.start_byte + bytes + Buffer.byteLength(match[0])]]
      }
    }
    if (!Array.isArray(anchors)) return out
    const find = this.db.prepare('select id from symbol where stable_key = ?').pluck()
    for (const item of anchors) {
      if (!Array.isArray(item)) continue
      const [lo, hi, key] = item
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < r.start_byte || hi > r.end_byte || lo >= hi) continue
      const start = t.char(lo), end = t.char(hi), name = t.text.slice(start, end)
      if (key === undefined) {
        const candidates = r.origin === 'syntax' && mod ? [mod] : this.candidates(r)
        const ext = r.target_kind === 'external' && r.target_id ? this.db.prepare('select module,name from external_symbol where id=?').get(r.target_id) as NameSite['external'] : undefined
        out.push({ ...t.at(start), name, relationships: ['imports'], evidence_ids: [r.evidence_id], resolution: candidates && mod ? 'candidate' : r.resolution,
          ...(basis ? { basis: candidates ? 'inferred' : basis } : {}), ...(candidates ? { candidates } : mod ? { target: mod } : {}),
          ...(ext ? { external: ext } : {}), ...(r.reason ? { reason: r.reason } : {}), start, end, whole: false, group: `${start}|${mod?.id ?? r.id}` })
        continue
      }
      if (typeof key !== 'string') continue
      const id = find.get(key) as string | undefined, target = id && this.target(id)
      if (!target) continue
      out.push({ ...t.at(start), name, relationships: ['imports'], evidence_ids: [r.evidence_id], resolution: 'resolved', basis: 'observed',
        target, start, end, whole: false, group: `${start}|${id}` })
    }
    return out
  }
}

/** Code with its strings and comments blanked, so a name inside them is not taken for the use; a seam's site keeps its strings. */
const blankFor = (r: Row, s: string) => (CODE.has(r.origin) ? blank(s) : s)

/** One row per name and target: the relationships recorded at the same name merge, in column order, then by target. */
function merge(sites: Located[]): Located[] {
  const by = new Map<string, Located>()
  for (const s of sites) {
    const had = by.get(s.group)
    if (!had) { by.set(s.group, { ...s, relationships: [...s.relationships] }); continue }
    for (const r of s.relationships) if (!had.relationships.includes(r)) had.relationships.push(r)
    for (const id of s.evidence_ids) if (!had.evidence_ids.includes(id)) had.evidence_ids.push(id)
    if (had.basis !== s.basis) had.basis = 'inferred'
  }
  const key = (s: Located) => `${s.target?.path ?? ''}\0${s.group}`
  return [...by.values()].map((s) => ({ ...s, relationships: s.relationships.sort(), evidence_ids: s.evidence_ids.sort() })).sort((a, b) => a.start - b.start || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
}
