// Constrained name matching (FR171 to FR180): the syntax tier names a call, a supertype or an import and never binds it; this pass binds
// the ones the language's own rules allow, for Go, Java, Rust, C, C++, Objective-C, Kotlin, PHP, Ruby, Lua, Zig, Dart, Elixir, C# and Python without Pyright, from facts the other adapters already recorded: the module graph (the
// build adapter's `contains` and `depends_on`), each file's imports and package, and visibility. It runs once over every index, on
// the per-file facts the syntax adapter answered (cached or not), so an incremental index equals a clean one (FR014).
//
// A name match is never a resolved edge (FR023). One reachable target is a `candidate`, several are `ambiguous` (at most CAP listed,
// the rest counted), and a name found only in a module the source does not depend on is unresolved `dependency_missing`. Anything the
// rules cannot judge keeps the row the adapter wrote.
import path from 'node:path'
import { bind, type Item, type Model, type Project, type Rel, type Sym } from './common.js'
import { resolveC } from './c.js'
import { resolveCsharp } from './csharp.js'
import { resolveDart } from './dart.js'
import { resolveElixir } from './elixir.js'
import { resolveGo } from './go.js'
import { resolveJava } from './java.js'
import { resolveKotlin } from './kotlin.js'
import { resolveObjc } from './objc.js'
import { resolveZig } from './zig.js'
import { resolveLua } from './lua.js'
import { resolvePhp } from './php.js'
import { resolvePython } from './python.js'
import { resolveRuby } from './ruby.js'
import { resolveRust } from './rust.js'

export type { Sym } from './common.js'

/** Bump when a rule changes what is bound: it is part of a snapshot's identity, so an older snapshot is never reused. A test keeps the hash of this directory's sources in resolution.lock.json beside it. */
export const RESOLUTION_VERSION = 32
/** The conventional place of test sources in a Maven or Gradle module. */
const RECENT_FILES = 64
const LANGUAGES = /\.(go|java|rs|c|h|m|cc|cpp|cxx|hpp|hh|hxx|kt|php|rb|lua|zig|dart|ex|exs|cs|py|pyi)$/
const TEST_SOURCES = /(^|\/)src\/[^/]*[tT]est[^/]*\//
const ECO: Array<[RegExp, Project['eco']]> = [[/^go\.mod$/, 'go'], [/^pom\.xml$/, 'maven'], [/^(settings|build)\.gradle(\.kts)?$/, 'gradle'], [/^Cargo\.toml$/, 'cargo'], [/^composer\.json$/, 'composer'], [/\.gemspec$/, 'gem']]
const ecoOf = (manifest: string): Project['eco'] => ECO.find(([re]) => re.test(path.posix.basename(manifest)))?.[1] ?? 'npm'

/** Binds what the rules can bind; every other item is returned as it came. */
export function constrain<P extends { id: string }>(symbols: Sym[], items: Array<Item<P>>, read: (file: string) => Buffer | undefined, generated: (file: string) => boolean = () => false): Array<Item<P> & { qualified?: true }> {
  const syntaxRels = items.filter((i) => (i.rel.origin === 'syntax' && (i.producer.id === 'syntax' || (i.producer.id === 'scip' && i.rel.type === 'imports' && i.rel.reason === 'import_unresolved'))) ||
    // Python with Pyright off leaves every call, base and class use unresolved, and says so.
    (i.producer.id === 'python' && i.rel.resolution === 'unresolved' && i.rel.detail?.why === 'pyright_off')).map((i) => i.rel)
  // An auto-configuration list names classes by qualified name (#1093): the build adapter's rows, bound below to the Java or Kotlin classes of that name.
  const listed = items.filter((i) => i.producer.id === 'build' && i.rel.detail?.rule === 'spring_imports' && i.rel.detail.name)
  if (!listed.length && !syntaxRels.some((r) => LANGUAGES.test(r.site.path))) return items
  // The module graph: a project's files, and the projects it declares a dependency on.
  const projects = new Map(symbols.filter((s) => s.producer === 'build' && s.kind === 'project').map((s) => [s.local_id, { id: s.local_id, name: s.name, manifest: s.path, dir: path.posix.dirname(s.path) === '.' ? '' : path.posix.dirname(s.path), eco: ecoOf(s.path) } satisfies Project]))
  const containing = new Map<string, Project>()
  // Each dependency with the scopes it was declared in: none is the compile scope.
  const deps = new Map<string, Map<string, Set<string>>>()
  // The names of every dependency a module declares, bound or not, so a name no rule finds is never called undeclared when it is declared.
  const named = new Map<string, Set<string>>()
  const autoload: Model['autoload'] = []
  // Composer's `autoload-dev` directories of each project: its test sources, which see a `require-dev` package.
  const devDirs = new Map<string, string[]>()
  for (const { rel, producer } of items) {
    if (producer.id !== 'build') continue
    const from = rel.source.symbol ? projects.get(rel.source.symbol) : undefined
    if (!from) continue
    if (rel.type === 'contains' && rel.target?.file) containing.set(rel.target.file, from)
    if (rel.type === 'reads_config' && rel.detail?.autoload === 'psr-4' && rel.detail.prefix !== undefined && rel.detail.path !== undefined) autoload.push({ project: from, prefix: rel.detail.prefix, dir: rel.detail.path })
    if (rel.type === 'reads_config' && rel.detail?.dev === 'true' && rel.detail.path) devDirs.set(from.id, [...(devDirs.get(from.id) ?? []), rel.detail.path])
    if (rel.type === 'depends_on' || rel.type === 'depends_on_package') {
      const name = rel.target?.external?.name ?? rel.detail?.name ?? (rel.target?.symbol ? projects.get(rel.target.symbol)?.name : undefined)
      if (name) named.set(from.id, (named.get(from.id) ?? new Set()).add(name.replace(/-/g, '_')))
    }
    if (rel.type === 'depends_on' && rel.resolution === 'resolved' && rel.target?.symbol) {
      const to = deps.get(from.id) ?? new Map<string, Set<string>>()
      to.set(rel.target.symbol, (to.get(rel.target.symbol) ?? new Set()).add(rel.detail?.scope ?? ''))
      deps.set(from.id, to)
    }
  }
  // The rules read a file's text at each site, and the sites of one file come together: the files last read stay in memory, so a
  // pass over a large repository reads each file about once and holds a few, not all of them.
  const recent = new Map<string, Buffer | undefined>()
  const cachedRead = (file: string) => {
    const hit = recent.has(file), buf = hit ? recent.get(file) : read(file)
    recent.delete(file)
    recent.set(file, buf)
    if (!hit && recent.size > RECENT_FILES) recent.delete(recent.keys().next().value!)
    return buf
  }
  const model: Model = {
    symbols: symbols.filter((s) => s.producer === 'syntax' || s.producer === 'python'),
    projectOf: (file, eco) => { const p = containing.get(file); return p && eco.includes(p.eco) ? p : undefined },
    sees: (from, to, file, test) => {
      if (from === to) return true
      const scopes = from && to ? deps.get(from.id)?.get(to.id) : undefined
      return !!scopes && (scopes.has('') || (scopes.has('test') && (test || TEST_SOURCES.test(file) || !!devDirs.get(from!.id)?.some((d) => file.startsWith(d)))))
    },
    declares: (from, name) => !!from && !!named.get(from.id)?.has(name.replace(/-/g, '_')),
    read: cachedRead,
    generated,
    autoload,
  }
  const replaced = new Map<Rel, Rel>(), added: Rel[] = []
  // The index owns the symbols of the PHP files it has a document for (the syntax tier's are dropped), and a `use` of one of its classes is a name
  // PHP's rules can bind: the class is a candidate under the index's own id, so the row's ids are then written as `<producer>:<id>` (FR6602).
  const scipPhp = new Map(symbols.filter((s) => s.producer === 'scip' && s.path.endsWith('.php')).map((s) => [s.local_id, s]))
  const phpModel: Model = { ...model, symbols: [...model.symbols, ...scipPhp.values()] }
  // scip-ruby records no occurrence for a required file, so its `require` is a row the index leaves unresolved; the files the index has a document for
  // are the targets a `require` can name, by their module symbol (FR7000).
  const scipRuby = new Map(symbols.filter((s) => s.producer === 'scip' && s.path.endsWith('.rb') && s.kind === 'module').map((s) => [s.local_id, s] as const))
  const rubyModel: Model = { ...model, symbols: [...model.symbols, ...scipRuby.values()] }
  const scipOwned = new Map([...scipPhp, ...scipRuby])
  const resolvers: Array<(m: Model, rels: Rel[], added: Rel[]) => Map<Rel, Rel>> = [resolveGo, resolveJava, resolveRust, resolveC, resolveKotlin, (_, rels) => resolvePhp(phpModel, rels), (_, rels) => resolveRuby(rubyModel, rels), resolveLua, resolveZig, resolveDart, resolveElixir, resolveObjc, resolveCsharp, resolvePython]
  for (const resolve of resolvers) for (const [from, to] of resolve(model, syntaxRels, added)) replaced.set(from, to)
  // Candidates are the syntax tier's symbols, named under its producer in a row the build adapter wrote.
  const crossed = new Set<Rel>()
  if (listed.length) {
    const classes = new Map<string, Sym[]>()
    for (const s of model.symbols) if ((s.kind === 'class' || s.kind === 'interface') && /\.(java|kt)$/.test(s.path)) classes.set(s.qualified_name, [...(classes.get(s.qualified_name) ?? []), s])
    for (const { rel } of listed) { const found = classes.get(rel.detail!.name!.replace(/\$/g, '.')); if (found) { const b = bind(rel, found, 'spring_imports'); replaced.set(rel, b); crossed.add(b) } }
  }
  const syntaxIds = new Set(model.symbols.map((s) => s.local_id))
  const viaIndex = (rel: Rel) => !!rel.candidates?.some((c) => scipOwned.has(c) && !syntaxIds.has(c))
  const qualify = (rel: Rel): Rel => ({ ...rel, ...(rel.source.symbol ? { source: { ...rel.source, symbol: `syntax:${rel.source.symbol}` } } : {}), candidates: rel.candidates!.map((c) => (scipOwned.has(c) && !syntaxIds.has(c) ? `scip:${c}` : `syntax:${c}`)) })
  // An index import bound here is the syntax tier's row, not the index's, and its candidates are the syntax tier's module symbols.
  const result: Array<Item<P> & { qualified?: true }> = replaced.size ? items.map((i) => {
    const rel = replaced.get(i.rel)
    if (!rel) return i
    const producer = i.producer.id === 'scip' ? { ...i.producer, id: 'syntax' } : i.producer
    return viaIndex(rel) || crossed.has(rel) ? { ...i, rel: qualify(rel), producer, qualified: true as const } : { ...i, rel, producer }
  }) : items
  // A row a rule adds is the syntax tier's, written by the producer of the rows it read.
  const producer = items.find((i) => i.producer.id === 'syntax')?.producer
  return producer && added.length ? [...result, ...added.map((rel) => ({ rel, producer }))] : result
}
