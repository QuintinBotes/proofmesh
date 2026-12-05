// Dead code, import cycles, entry points and hubs, answered from the resolved relationships of a sealed snapshot (#34, FR940 to FR949).
// Every query reads the snapshot only: manifests are read from the captured file content, never from the working tree.
import path from 'node:path'
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { excludeGeneratedSql } from './generated-policy.js'
import { isTestPath, rolesSql } from './tests.js'
import { tokenTerms } from '../indexer/terms.js'
import { hasMetrics, METRICS, type Metric } from '../indexer/metrics.js'

/** Relationship types by which one symbol uses another. `contains` and `overrides` are structure, not use. */
export const USE_TYPES = ['calls', 'references', 'inherits', 'implements', 'imports', 'injects', 'renders', 'uses_hook', 'uses_context', 'provides_context'] as const
/** Relationship types by which a framework, not code, reaches a symbol: a route, a job, a handler or a registration. */
const FRAMEWORK_TYPES = ['exposes', 'runs', 'handles', 'registered_as', 'dispatches_to', 'consumes', 'listens_on'] as const
const marks = (n: number) => Array(n).fill('?').join(', ')
const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]) }
/** A path prefix in SQL, case-sensitive as the filters in JavaScript are (LIKE folds ASCII case). Bind the prefix, or '' for none. */
const UNDER = 'instr(f.path, ?) = 1'
/** Generated files are left out of a listing unless asked for (FR299). */
const notGenerated = (include: boolean) => (include ? '' : ` and ${excludeGeneratedSql()}`)
/** A symbol nested in another symbol of its file (a member, a local); a namespace or module does not count as nesting. */
const NESTED_SQL = "exists (select 1 from symbol t where t.file_id = s.file_id and t.id <> s.id and t.kind not in ('module', 'namespace', 'project', 'package') and t.start_byte <= s.start_byte and t.end_byte >= s.end_byte and (t.start_byte < s.start_byte or t.end_byte > s.end_byte))"

// ---------- package manifests ----------
export type ManifestEntry = { kind: 'main' | 'bin' | 'exports'; manifest: string; line: number; target: string; file: string | null }

/** The entry files the indexed package.json files name in main, module, types, exports and bin, mapped to indexed files where one matches. */
export function manifestEntries(db: Database.Database, store: EvidenceStore): ManifestEntry[] {
  const indexed = new Set((db.prepare("select path from file where disposition = 'indexed'").all() as Array<{ path: string }>).map((f) => f.path))
  const out: ManifestEntry[] = []
  for (const m of db.prepare("select path, content_hash from file where disposition = 'indexed' and (path = 'package.json' or path like '%/package.json') order by path").all() as Array<{ path: string; content_hash: string }>) {
    const text = store.read(m.content_hash)?.toString('utf8')
    let json: Record<string, unknown>
    try { json = JSON.parse(text ?? '') } catch { continue }
    const lines = (text ?? '').split('\n')
    const lineOf = (key: string) => Math.max(1, lines.findIndex((l) => l.includes(`"${key}"`)) + 1)
    const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [])
    const dir = path.posix.dirname(m.path)
    const add = (kind: ManifestEntry['kind'], key: string) => {
      for (const target of [...new Set(strings(json[key]))]) out.push({ kind, manifest: m.path, line: lineOf(target) > 1 ? lineOf(target) : lineOf(key), target, file: resolveEntry(indexed, dir, target) })
    }
    for (const key of ['main', 'module', 'types', 'typings']) add('main', key)
    add('exports', 'exports')
    add('bin', 'bin')
  }
  return out
}

/** The indexed file a manifest path names: as written, as its TypeScript source (.js to .ts), or its index file. No dist-to-src guess. */
function resolveEntry(indexed: Set<string>, dir: string, target: string): string | null {
  if (target.includes('*')) return null
  const p = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, target)).replace(/^\.\//, '')
  const stem = p.replace(/\.d\.ts$|\.[cm]?jsx?$/, '')
  return [p, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${p}/index.ts`, `${p}/index.js`].find((c) => indexed.has(c)) ?? null
}

// ---------- the file import graph ----------
type ImportEdge = { from: string; to: string; line: number; kind: string; inferred: boolean }

/**
 * Resolved imports between indexed files, and imports bound to one candidate module (inferred), with the import's line; with `kind`, only
 * those of that kind: a C# `using` imports every file of a namespace, millions of edges a caller after re-exports need not read (#845).
 */
function importEdges(db: Database.Database, only: { kind?: string; resolved?: false; fromPrefix?: string } = {}): ImportEdge[] {
  const line = '(select e.start_line from assertion_evidence ae join evidence e on e.id = ae.evidence_id where ae.assertion_id = a.id order by e.start_byte limit 1)'
  const kind = "coalesce(json_extract(a.detail, '$.kind'), 'static')"
  const where = only.kind === undefined ? '' : ` and ${kind} = @kind`
  const args = { ...(only.kind === undefined ? {} : { kind: only.kind }), prefix: only.fromPrefix ?? '' }
  const resolved = only.resolved === false ? [] : db.prepare(`select fa.path as "from", fb.path as "to", ${line} as line, ${kind} as kind, 0 as inferred
    from assertion a join file fa on fa.id = a.source_id join file fb on fb.id = a.target_id
    where a.type = 'imports' and a.resolution = 'resolved' and a.source_kind = 'file' and a.target_kind = 'file' and fa.id <> fb.id and instr(fa.path, @prefix) = 1${where}`).all(args) as ImportEdge[]
  // A syntax-tier import bound to exactly one module is a candidate edge: followed, and marked inferred (#10).
  const candidate = db.prepare(`select fa.path as "from", fb.path as "to", ${line} as line, ${kind} as kind, 1 as inferred
    from assertion a join file fa on fa.id = (case a.source_kind when 'file' then a.source_id else (select file_id from symbol where id = a.source_id) end)
    join assertion_candidate c on c.assertion_id = a.id join symbol m on m.id = c.symbol_id and m.kind = 'module' join file fb on fb.id = m.file_id
    where a.type = 'imports' and a.resolution = 'candidate' and fa.id <> fb.id and instr(fa.path, @prefix) = 1${where}`).all(args) as ImportEdge[]
  return [...resolved, ...candidate].map((e) => ({ ...e, inferred: !!e.inferred }))
}

/** Strongly connected components of more than one node (Tarjan), iterative so a deep import chain cannot overflow the stack. */
export function components(nodes: string[], adj: Map<string, string[]>): string[][] {
  const index = new Map<string, number>(), low = new Map<string, number>(), on = new Set<string>(), stack: string[] = [], out: string[][] = []
  let counter = 0
  for (const root of nodes) {
    if (index.has(root)) continue
    const work: Array<[string, number]> = [[root, 0]]
    index.set(root, counter); low.set(root, counter++); stack.push(root); on.add(root)
    while (work.length) {
      const top = work[work.length - 1]!, [v, i] = top, next = adj.get(v) ?? []
      if (i < next.length) {
        top[1]++
        const w = next[i]!
        if (!index.has(w)) { index.set(w, counter); low.set(w, counter++); stack.push(w); on.add(w); work.push([w, 0]) }
        else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!))
        continue
      }
      work.pop()
      if (work.length) { const u = work[work.length - 1]![0]; low.set(u, Math.min(low.get(u)!, low.get(v)!)) }
      if (low.get(v) === index.get(v)) {
        const c: string[] = []
        for (let w: string | undefined; w !== v;) { w = stack.pop()!; on.delete(w); c.push(w) }
        if (c.length > 1) out.push(c.sort())
      }
    }
  }
  return out
}

export type CycleEdge = { cycle: number; from: string; to: string; line: number; kind: string; inferred: boolean }
export type Cycle = { cycle: number; type_only: boolean; inferred: boolean; files: string[]; edges: number }

/**
 * Import cycles among the files under a prefix: each strongly connected set once, with every import between its files. Runtime cycles come
 * first; with type-only imports included, a set that is a cycle only through them is listed apart, marked type_only. A cycle that holds
 * only through an inferred import is marked inferred.
 */
export function findCycles(db: Database.Database, o: { pathPrefix?: string; includeTypeOnly: boolean; includeTests: boolean; isTest: (p: string) => boolean }): { cycles: Cycle[]; edges: CycleEdge[] } {
  const inScope = (p: string) => (!o.pathPrefix || p.startsWith(o.pathPrefix)) && (o.includeTests || !o.isTest(p))
  const all = importEdges(db).filter((e) => inScope(e.from) && inScope(e.to))
  const sccs = (edges: ImportEdge[]) => {
    const adj = new Map<string, string[]>()
    for (const e of edges) push(adj, e.from, e.to)
    return components([...new Set(edges.flatMap((e) => [e.from, e.to]))].sort(), adj)
  }
  const runtimeEdges = all.filter((e) => e.kind !== 'type_only')
  const runtime = sccs(runtimeEdges)
  const key = (c: string[]) => c.join('\n')
  const seen = new Set(runtime.map(key))
  // A set type-only imports make strongly connected, or join to a runtime cycle, is listed apart; its imports already listed under a
  // runtime cycle are not listed again.
  const typed = o.includeTypeOnly ? sccs(all).filter((c) => !seen.has(key(c))) : []
  const runtimeOf = new Map<string, number>()
  for (const [i, c] of runtime.entries()) for (const f of c) runtimeOf.set(f, i)
  const listed = (e: ImportEdge) => e.kind !== 'type_only' && runtimeOf.has(e.from) && runtimeOf.get(e.from) === runtimeOf.get(e.to)
  // The component of each file when inferred imports are left out, over the same kinds of import: a cycle whose files fall apart
  // without them needs one.
  const componentOf = (edges: ImportEdge[]) => {
    const m = new Map<string, number>()
    for (const [i, c] of sccs(edges.filter((e) => !e.inferred)).entries()) for (const f of c) m.set(f, i)
    return m
  }
  const precise = { runtime: componentOf(runtimeEdges), all: componentOf(all) }
  const bySize = (a: string[], b: string[]) => b.length - a.length || (a[0]! < b[0]! ? -1 : 1)
  const cycles: Cycle[] = [], edges: CycleEdge[] = []
  for (const [typeOnly, list] of [[false, runtime.sort(bySize)], [true, typed.sort(bySize)]] as const) {
    for (const files of list) {
      const n = cycles.length + 1, inside = new Set(files)
      const own = all.filter((e) => inside.has(e.from) && inside.has(e.to) && (typeOnly ? !listed(e) : e.kind !== 'type_only'))
        .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.line - b.line || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0)))
      // One row per import site: a file importing another twice on one line is one edge.
      const unique = own.filter((e, i) => i === 0 || e.from !== own[i - 1]!.from || e.to !== own[i - 1]!.to || e.line !== own[i - 1]!.line)
      const map = typeOnly ? precise.all : precise.runtime, p = map.get(files[0]!)
      cycles.push({ cycle: n, type_only: typeOnly, inferred: p === undefined || files.some((f) => map.get(f) !== p), files, edges: unique.length })
      for (const e of unique) edges.push({ cycle: n, from: e.from, to: e.to, line: e.line, kind: e.kind, inferred: e.inferred })
    }
  }
  return { cycles, edges }
}

// ---------- entry points ----------
export type EntryPoint = { reason: 'not_imported' | 'endpoint' | 'job' | 'main' | 'bin' | 'exports' | 'deploy' | 'storybook'; path: string; line: number; name: string | null; kind: string | null; id: string | null; manifest?: string; target?: string }

/** Files of languages whose files use each other inside a package with no import: Java and Kotlin by package, Go by package directory. */
const PACKAGE_FILES = /\.(?:java|kts?|go)$/

/**
 * The files under the prefix, of those languages, that another file under the prefix uses without an import (only these are asked about, so the target is bound to the prefix too and the edge table is read by its destination index): a resolved or candidate call, reference, inheritance
 * or injection that names a symbol in them, or a Go package import, which names every file of the package (an ambiguous row).
 */
function usedAcrossFiles(db: Database.Database, prefix: string): Set<string> {
  const types = USE_TYPES.map((t) => `'${t}'`).join(', '), ext = "(fb.path like '%.java' or fb.path like '%.kt' or fb.path like '%.kts' or fb.path like '%.go')"
  // A prefix bounds the targets to its files' symbols, so the edge and candidate tables are read by destination; with none, every row is wanted and the join is cheaper unbounded.
  const files = prefix ? 'with pf as materialized (select f.id from file f where instr(f.path, @prefix) = 1)' : ''
  const rows = [
    ...db.prepare(`${files} select distinct fa.path as "from", fb.path as "to" from edge e left join symbol s on s.id = e.src join file fa on fa.id = coalesce(s.file_id, e.src) left join symbol t on t.id = e.dst join file fb on fb.id = coalesce(t.file_id, e.dst)
      where ${prefix ? 'e.dst in (select t2.id from pf cross join symbol t2 on t2.file_id = pf.id union select id from pf) and' : ''} e.resolution = 'resolved' and e.type in (${types}) and fa.id <> fb.id and ${ext} and instr(fa.path, @prefix) = 1 and instr(fb.path, @prefix) = 1`).all({ prefix }),
    ...db.prepare(`${files} select distinct fa.path as "from", fb.path as "to" from assertion a join file fa on fa.id = (case a.source_kind when 'file' then a.source_id else (select file_id from symbol where id = a.source_id) end)
      join assertion_candidate c on c.assertion_id = a.id join symbol m on m.id = c.symbol_id join file fb on fb.id = m.file_id
      where ${prefix ? 'c.symbol_id in (select t2.id from pf cross join symbol t2 on t2.file_id = pf.id) and' : ''} a.type in (${types}) and a.resolution in ('candidate', 'ambiguous') and fa.id <> fb.id and ${ext} and instr(fa.path, @prefix) = 1 and instr(fb.path, @prefix) = 1`).all({ prefix }),
  ] as Array<{ from: string; to: string }>
  return new Set(rows.map((r) => r.to))
}

/** A Storybook story file: the tool loads its exports by convention, so nothing imports them (#1077). */
export const STORY_FILE = /\.stor(?:y|ies)\.(?:[cm]?[jt]sx?|mdx)$/

/** Modules nothing in scope imports, then framework entry points (endpoints, jobs), the entries package manifests name and the modules deploy files run. */
export function findEntryPoints(db: Database.Database, store: EvidenceStore, o: { pathPrefix?: string; includeTests: boolean; includeGenerated: boolean; isTest: (p: string) => boolean }): EntryPoint[] {
  const inPrefix = (p: string) => !o.pathPrefix || p.startsWith(o.pathPrefix)
  // The files an import in scope reaches, as importEdges finds them but by the edge table and with no line: a C# `using` imports every file of its namespace (#1078).
  const imported = new Set(db.prepare(`select path from file where id in (select dst from edge where type = 'imports' and resolution = 'resolved' and src <> dst
    and src in (select f.id from file f where ${UNDER}))`).pluck().all(o.pathPrefix ?? '') as string[])
  for (const e of importEdges(db, { resolved: false, fromPrefix: o.pathPrefix })) imported.add(e.to)
  const unimported = (db.prepare(`select f.path from file f join symbol s on s.file_id = f.id and s.kind = 'module' where f.disposition = 'indexed' and ${UNDER}${notGenerated(o.includeGenerated)} group by f.id order by f.path`).all(o.pathPrefix ?? '') as Array<{ path: string }>)
    .filter((f) => !imported.has(f.path) && (o.includeTests || !o.isTest(f.path)))
  // A file of a package is used by another file of it with no import (Java, Kotlin, Go): it is used when another file's resolved or candidate use names a symbol in it (#950).
  const used = unimported.some((f) => PACKAGE_FILES.test(f.path)) ? usedAcrossFiles(db, o.pathPrefix ?? '') : new Set<string>()
  const modules = unimported.filter((f) => !used.has(f.path)).map((f): EntryPoint => ({ reason: STORY_FILE.test(f.path) ? 'storybook' : 'not_imported', path: f.path, line: 1, name: null, kind: 'module', id: null }))
  // An endpoint symbol that exists only as the target of an outbound call (a fetch, an HTTP client) is a client, not a route the code serves (#952).
  const framework = (db.prepare(`select s.id, s.kind, s.name, s.qualified_name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind in ('endpoint', 'job') and ${UNDER}${notGenerated(o.includeGenerated)}
    and not (s.kind = 'endpoint' and exists (select 1 from assertion c where c.type = 'dispatches_to' and c.target_id = s.id and json_extract(c.detail, '$.direction') = 'outbound') and not exists (select 1 from assertion x where x.source_id = s.id))
    order by s.kind, f.path, s.start_line, s.qualified_name, s.id`).all(o.pathPrefix ?? '') as Array<{ id: string; kind: 'endpoint' | 'job'; name: string; qualified_name: string; path: string; line: number }>)
    .map((s): EntryPoint => ({ reason: s.kind, path: s.path, line: s.line, name: s.qualified_name, kind: s.kind, id: s.id }))
  const manifests = manifestEntries(db, store).filter((m) => inPrefix(m.file ?? m.manifest))
    .map((m): EntryPoint => ({ reason: m.kind, path: m.file ?? m.manifest, line: m.file ? 1 : m.line, name: m.file ? null : m.target, kind: null, id: null, manifest: m.manifest, target: m.target }))
  // A module a container, Compose service, workload or CI job runs, at the deploy file that runs it (FR2240 scenario 5).
  const deploy = (db.prepare(`select distinct f.path, sf.path as manifest, coalesce(json_extract(a.detail, '$.command'), '') as target from assertion a join file f on f.id = a.target_id join symbol s on s.id = a.source_id join file sf on sf.id = s.file_id
    where a.type = 'runs' and a.target_kind = 'file' and a.resolution = 'resolved' and s.kind in ('image', 'service', 'workload', 'job') and exists (select 1 from symbol m where m.file_id = f.id and m.kind = 'module') and ${UNDER}${notGenerated(o.includeGenerated)}
    order by f.path, sf.path, target`).all(o.pathPrefix ?? '') as Array<{ path: string; manifest: string; target: string }>)
    .filter((d) => o.includeTests || !o.isTest(d.path))
    .map((d): EntryPoint => ({ reason: 'deploy', path: d.path, line: 1, name: null, kind: null, id: null, manifest: d.manifest, target: d.target }))
  return [...modules, ...framework, ...manifests, ...deploy]
}

// ---------- unused ----------
export type UnusedRow = { id: string; kind: string; name: string; qualified_name: string; path: string; line: number; group: 'unused' | 'reachable_only_by' | 'possibly_used'; by?: 'test' | 'framework' | 'public_export'; sites?: number; inferred?: boolean; scan?: string }

const TS_FAMILY = /\.(?:[cm]?[jt]sx?|vue|svelte)$/
/** Markup that names code (XAML, Razor, ASP.NET) which no adapter reads references from, so a name in it is a possible use even of a C# or TypeScript symbol (#988). */
const BINDING_MARKUP = /\.(?:xaml|axaml|cshtml|razor|aspx|ascx)$/i
/** Whether the adapter of this file records the references a symbol of this kind has (C# uses of declarations, TypeScript uses of types and values, Python uses of classes and functions): where it does not, no reference is no evidence of no use. */
export const recordsReferences = (file: string, kind: string) => file.endsWith('.cs') || TS_FAMILY.test(file) || (file.endsWith('.py') && (kind === 'class' || kind === 'function'))

/**
 * An unused symbol whose language records no reference to it is possibly_used when its name is mentioned beyond its own declarations (#988): in any
 * file for a language with no reference recording, in markup that binds code by name for one that has it. The count is the mentions, as sites.
 * A cut at the deadline leaves the rest possibly_used.
 */
function mentionedElsewhere(db: Database.Database, store: EvidenceStore, pending: UnusedRow[], deadline?: number) {
  const names = new Map<string, UnusedRow[]>()
  for (const r of pending) names.set(r.name, [...(names.get(r.name) ?? []), r])
  const counts = new Map<string, { any: number; markup: number }>([...names.keys()].map((n) => [n, { any: 0, markup: 0 }]))
  const needAll = pending.some((r) => !recordsReferences(r.path, r.kind))
  let cut = false
  if (db.prepare("select 1 from sqlite_master where name = 'term'").get()) {
    // The term index holds each file's words by line: a name's joined term (`amqpUri` is `amqpuri`) counts its occurrences with one indexed read.
    // shortcut: terms are lower-cased and unseparated, so `AmqpUri` and `amqp_uri` count too, which only moves a row toward possibly_used; a name with no term (one letter, a stop word) counts as no mention.
    const lookup = db.prepare('select f.path, t.lines from term t join file f on f.id = t.file_id where t.term = ?')
    for (const [name, c] of counts) {
      if (deadline !== undefined && Date.now() > deadline) { cut = true; break }
      const terms = tokenTerms(name), term = terms.at(-1)
      if (!term) continue
      for (const r of lookup.iterate(term) as Iterable<{ path: string; lines: string }>) {
        const n = r.lines.split(' ').filter((l) => l !== '0').length
        const markup = BINDING_MARKUP.test(r.path)
        if (markup || needAll) { c.any += n; if (markup) c.markup += n }
      }
    }
  } else {
    // A snapshot sealed before the term index (format 0.13): read the captured text.
    const files = db.prepare("select path, content_hash from file where disposition = 'indexed' and content_hash is not null").all() as Array<{ path: string; content_hash: string }>
    for (const f of files) {
      if (deadline !== undefined && Date.now() > deadline) { cut = true; break }
      const markup = BINDING_MARKUP.test(f.path)
      if (!markup && !needAll) continue
      const content = store.read(f.content_hash)
      if (!content || content.length > 2_000_000) continue
      for (const m of content.toString('utf8').matchAll(/[A-Za-z_$][\w$]*/g)) { const c = counts.get(m[0]); if (c) { c.any++; if (markup) c.markup++ } }
    }
  }
  const declared = db.prepare('select count(*) as n from symbol where name = ?')
  for (const [name, rs] of names) {
    const c = counts.get(name)!, own = (declared.get(name) as { n: number }).n
    for (const r of rs) {
      const sites = recordsReferences(r.path, r.kind) ? c.markup : Math.max(0, c.any - own)
      if (cut || sites) { r.group = 'possibly_used'; if (sites) r.sites = sites }
    }
  }
}

/**
 * Symbols under a prefix that nothing in the repository uses through a resolved relationship. One that only test code, a framework
 * registration or a package's public exports reach is listed under reachable_only_by; one an inferred edge or an unresolved call by its
 * name could reach is listed under possibly_used, with the count of such sites.
 */
export function findUnused(db: Database.Database, store: EvidenceStore, o: { kinds: string[]; pathPrefix?: string; topLevelOnly: boolean; includeTests: boolean; includeGenerated: boolean; deadline?: number }): { rows: UnusedRow[]; checked: number; stopped: boolean; fallback: { files: number; reasons: string[] }; scans: { read: string[]; open: string[] } } {
  // A snapshot sealed before roles existed (format 0.9) has no roles column.
  const roles = rolesSql(db, 's')
  const symbolKinds = o.kinds.filter((k) => k !== 'module')
  const candidates = symbolKinds.length ? db.prepare(`select s.id, s.kind, s.name, s.qualified_name, f.path, s.start_line as line, s.start_byte, s.evidence_id from symbol s join file f on f.id = s.file_id
    where s.kind in (${marks(symbolKinds.length)}) and f.disposition = 'indexed' and ${UNDER}${notGenerated(o.includeGenerated)}${o.includeTests ? '' : ` and not pm_is_test(f.path, ${roles})`}${o.topLevelOnly ? ` and not ${NESTED_SQL}` : ''}
    order by f.path, s.start_byte, s.qualified_name, s.id`).all(...symbolKinds, o.pathPrefix ?? '') as Array<Omit<UnusedRow, 'group'> & { start_byte: number; evidence_id: string }> : []
  // Each user of a symbol, and whether that user is test code; a symbol's use of itself (recursion) is no use, nor is a documentation comment naming it.
  const usersBy = (types: readonly string[]) => db.prepare(`select distinct e.src, coalesce(pm_is_test(f.path, ${roles}), 0) as test from edge e left join symbol s on s.id = e.src left join file f on f.id = coalesce(s.file_id, e.src)
    where e.dst = ? and e.src <> e.dst and e.resolution = 'resolved' and e.type in (${types.map((t) => `'${t}'`).join(', ')})
      and not exists (select 1 from assertion a where a.id = e.assertion_id and a.origin = 'documentation')`)
  const users = usersBy(USE_TYPES)
  // Through dispatch only a call or reference reaches an implementation; another implementation of the member is no user of it.
  const callers = usersBy(['calls', 'references'])
  const framework = db.prepare(`select 1 from edge where (dst = ? or src = ?) and resolution = 'resolved' and type in (${marks(FRAMEWORK_TYPES.length)}) limit 1`)
  // A class that declares an endpoint, job or handler is reached by the framework through its member (#1072): the edge sits on the member, within the class's range.
  const memberFramework = db.prepare(`select 1 from symbol t join symbol s on s.file_id = t.file_id join edge e on (e.dst = t.id or e.src = t.id) where s.id = ? and t.id <> s.id and t.kind not in ('module', 'namespace', 'project', 'package')
    and t.start_byte >= s.start_byte and t.end_byte <= s.end_byte and e.resolution = 'resolved' and e.type in (${marks(FRAMEWORK_TYPES.length)}) limit 1`)
  const reachedByFramework = (c: { id: string; kind: string }) => !!framework.get(c.id, c.id, ...FRAMEWORK_TYPES) || (c.kind === 'class' && !!memberFramework.get(c.id, ...FRAMEWORK_TYPES))
  // An implementation or override is used when the member it implements is: calls through an interface or base land on it (dispatch).
  const dispatched = db.prepare(`select t.dst from edge t where t.src = ? and t.type in ('implements', 'overrides') and t.resolution = 'resolved'`)
  // Declarations of one interface merge into it, and one inside `declare global` adds members the environment reads: a use of any of them is a use of each, and none is unused for want of a name use (#791).
  const merged = db.prepare("select s.id from symbol s where s.kind = 'interface' and s.name = ? and s.id <> ? and substr(s.qualified_name, instr(s.qualified_name, ':') + 1) = ?")
  const mergeScope = (c: { kind: string; qualified_name: string; path: string }) => {
    const tail = c.qualified_name.slice(c.qualified_name.indexOf(':') + 1)
    return c.kind === 'interface' && /\.[cm]?[jt]sx?$/.test(c.path) && c.qualified_name.includes(':') && tail.includes('.') ? tail : ''
  }
  const candidateSites = db.prepare("select count(distinct a.id) as n from assertion_candidate c join assertion a on a.id = c.assertion_id where c.symbol_id = ? and a.resolution in ('candidate', 'ambiguous') and a.origin <> 'documentation'")
  const byName = unresolvedCallNames(db)
  // Classes found by scanning an assembly are registered at run time, so no use of one is seen (#1128): an unused class of a scanned project is possibly_used, naming the scan.
  const scanned = new Map<string, string>(), matched = new Map<string, string>(), openScans: string[] = []
  const scanRows = db.prepare(`select json_extract(a.detail, '$.rule') as rule, json_extract(a.detail, '$.assemblies') as assemblies, json_extract(a.detail, '$.scan') as scan, json_extract(a.detail, '$.filter') as filter, json_extract(a.detail, '$.at') as at, s.qualified_name as cls, f.path, s.start_line as line from assertion a join symbol s on s.id = a.source_id join file f on f.id = s.file_id
    where a.type = 'registered_as' and a.resolution = 'unresolved' and json_extract(a.detail, '$.rule') in ('assembly_scan', 'assembly_scan_match') and not pm_is_test(f.path, ${roles}) order by f.path, s.start_line`).all() as Array<{ rule: string; assemblies: string | null; scan: string; filter: string | null; at: string | null; cls: string | null; path: string; line: number }>
  for (const r of scanRows) {
    const site = `${r.scan}${r.filter ? ` (filter: ${r.filter})` : ''} at ${r.at ?? `${r.path}:${r.line}`}`
    // A scan whose filter was read marks the classes that match it; any other scan marks every class of its assemblies.
    if (r.rule === 'assembly_scan_match') { if (!matched.has(r.cls!)) matched.set(r.cls!, site) }
    else if (r.filter) continue
    else if (r.assemblies) for (const a of r.assemblies.split(';')) { if (!scanned.has(a)) scanned.set(a, site) }
    else openScans.push(site)
  }
  const projectOfPath = db.prepare("select p.qualified_name as q from assertion a join symbol p on p.id = a.source_id join symbol m on m.id = a.target_id join file f on f.id = m.file_id where f.path = ? and a.type = 'contains' and p.kind = 'project' limit 1").pluck()
  const pub = publicFiles(db, store)
  const declaration = db.prepare('select object_hash, start_byte, end_byte from evidence where id = ?')
  const texts = new Map<string, string>()
  // The text of a declaration before the keyword that declares its name (`function f`, `const f`), read from the captured file: its
  // decorators and modifiers. The name is found after its keyword, never inside `export` or a decorator's argument.
  const modifiers = (c: { name: string; evidence_id: string }) => {
    const e = declaration.get(c.evidence_id) as { object_hash: string; start_byte: number; end_byte: number } | undefined
    if (!e) return ''
    if (!texts.has(e.object_hash)) texts.set(e.object_hash, store.read(e.object_hash)?.toString('latin1') ?? '')
    const head = texts.get(e.object_hash)!.slice(e.start_byte, Math.min(e.end_byte, e.start_byte + 400))
    const at = new RegExp(`\\b(?:function\\*?|class|interface|type|enum|const|let|var|namespace|module)\\s+${c.name.replace(/[$]/g, '\\$&')}(?![\\w$])`).exec(head)
    return at ? head.slice(0, at.index) : ''
  }
  // The local names a file exports by an export list (`export { f, g as h }`), read once per file.
  const lists = new Map<string, Set<string>>()
  const exportList = (evidenceId: string) => {
    const hash = (declaration.get(evidenceId) as { object_hash: string } | undefined)?.object_hash ?? ''
    if (!lists.has(hash)) {
      if (!texts.has(hash)) texts.set(hash, store.read(hash)?.toString('latin1') ?? '')
      lists.set(hash, new Set([...texts.get(hash)!.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}(?!\s*from\b)/g)].flatMap((m) => m[1]!.split(',').map((x) => x.trim().split(/\s+as\s+/)[0]!.replace(/^type\s+/, '')).filter(Boolean))))
    }
    return lists.get(hash)!
  }
  const usersOf = (id: string) => users.all(id) as Array<{ src: string; test: number }>
  // An extension or helper call names no static class, so a C# static class is used when anything outside it uses one of its members.
  const memberIds = db.prepare("select t.id from symbol t join symbol s on s.file_id = t.file_id where s.id = ? and t.id <> s.id and t.start_byte >= s.start_byte and t.end_byte <= s.end_byte")
  const memberUsers = (id: string) => {
    const inside = new Set([id, ...(memberIds.all(id) as Array<{ id: string }>).map((m) => m.id)])
    return [...inside].flatMap(usersOf).filter((u) => !inside.has(u.src))
  }
  const rows: UnusedRow[] = [], pending: UnusedRow[] = []
  let stopped = false, seen = 0
  for (const { start_byte: _b, evidence_id, ...c } of candidates) {
    // The rows listed so far are each decided alone, so a cut at the deadline leaves them correct (#798).
    if (o.deadline !== undefined && Date.now() > o.deadline) { stopped = true; break }
    seen++
    let found = usersOf(c.id)
    if (!found.length && c.kind === 'class' && c.path.endsWith('.cs') && /\bstatic\b/.test(modifiers({ name: c.name, evidence_id }))) found = memberUsers(c.id)
    if (!found.some((u) => !u.test || o.includeTests)) found = [...found, ...(dispatched.all(c.id) as Array<{ dst: string }>).flatMap((d) => callers.all(d.dst) as Array<{ src: string; test: number }>)]
    const scope = mergeScope(c), twins = scope ? (merged.all(c.name, c.id, scope) as Array<{ id: string }>) : []
    if (!found.some((u) => !u.test || o.includeTests)) found = [...found, ...twins.flatMap((t) => usersOf(t.id))]
    if (found.some((u) => !u.test || o.includeTests)) continue
    // A test caller does not rule out production code calling it through a site that did not resolve (#719).
    const sites = found.length && !reachedByFramework(c) ? (candidateSites.get(c.id) as { n: number }).n + (byName.get(c.name) ?? 0) : 0
    if (sites) rows.push({ ...c, group: 'possibly_used', sites })
    else if (reachedByFramework(c)) rows.push({ ...c, group: 'reachable_only_by', by: 'framework' })
    else if (found.length) rows.push({ ...c, group: 'reachable_only_by', by: 'test' })
    else if (STORY_FILE.test(c.path)) rows.push({ ...c, group: 'reachable_only_by', by: 'framework' })
    else if (pub.has(c.path) && (/\bexport\b/.test(modifiers({ name: c.name, evidence_id })) || exportList(evidence_id).has(c.name))) rows.push({ ...c, group: 'reachable_only_by', by: 'public_export' })
    else {
      // Ruby constants are not resolved (no autoload), so no class has a seen use: that is not evidence it is unused.
      if (c.kind === 'class' && c.path.endsWith('.rb')) { rows.push({ ...c, group: 'possibly_used' }); continue }
      const scan = (scanned.size || matched.size) && (c.kind === 'class' || c.kind === 'record') && c.path.endsWith('.cs') ? (scanned.get(projectOfPath.get(c.path) as string) ?? matched.get(c.qualified_name)) : undefined
      if (scan) { rows.push({ ...c, group: 'possibly_used', scan }); continue }
      if (twins.length || scope.startsWith('global.')) { rows.push({ ...c, group: 'possibly_used' }); continue }
      const inferred = (candidateSites.get(c.id) as { n: number }).n, named = byName.get(c.name) ?? 0
      if (inferred + named) rows.push({ ...c, group: 'possibly_used', sites: inferred + named, ...(inferred ? { inferred: true } : {}) })
      else { const row: UnusedRow = { ...c, group: 'unused' }; rows.push(row); pending.push(row) }
    }
  }
  if (pending.length) mentionedElsewhere(db, store, pending, o.deadline)
  const modules = o.kinds.includes('module') && !stopped ? unusedModules(db, o, pub) : { rows: [], checked: 0, stopped: false }
  rows.push(...modules.rows)
  stopped ||= modules.stopped
  // A file the syntax tier read for an adapter that failed or was missing has no resolved call or import, so nothing in its language is seen to be used (#752).
  const fell = db.prepare("select path, disposition_detail as detail from file where disposition = 'indexed' and (disposition_detail like 'adapter_failed:%' or disposition_detail like 'adapter_unavailable:%')").all() as Array<{ path: string; detail: string }>
  const exts = new Set(fell.map((f) => path.extname(f.path)))
  if (exts.size) for (const r of rows) if (r.group === 'unused' && exts.has(path.extname(r.path))) r.group = 'possibly_used'
  const rank = (r: UnusedRow) => (r.group === 'unused' ? 0 : r.group === 'reachable_only_by' ? 1 : 2)
  rows.sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.qualified_name < b.qualified_name ? -1 : a.qualified_name > b.qualified_name ? 1 : 0)))
  return { rows, checked: seen + modules.checked, stopped, fallback: { files: fell.length, reasons: [...new Set(fell.map((f) => f.detail))].sort() }, scans: { read: [...new Set(rows.filter((r) => r.scan).map((r) => r.scan!))], open: openScans } }
}

/**
 * The count of unresolved calls by the name of their callee. Any but one whose receiver is known to be a missing package could reach a symbol of that name; a bare name from
 * a missing import (an uninstalled workspace package) has no receiver to rule it out.
 */
export function unresolvedCallNames(db: Database.Database): Map<string, number> {
  const byName = new Map<string, number>()
  for (const r of db.prepare("select json_extract(detail, '$.callee') as callee, count(*) as n from assertion where type = 'calls' and resolution = 'unresolved' and (reason <> 'dependency_missing' or json_extract(detail, '$.callee') not glob '*[.:\\]*') and json_extract(detail, '$.callee') is not null group by callee").all() as Array<{ callee: string; n: number }>) {
    const name = String(r.callee).split(/[.:\\]/).pop()!
    byName.set(name, (byName.get(name) ?? 0) + r.n)
  }
  return byName
}

/** Files no other file imports and none of whose symbols another file uses; tests and manifest entries are listed apart. */
function unusedModules(db: Database.Database, o: { pathPrefix?: string; includeTests: boolean; includeGenerated: boolean; deadline?: number }, pub: Set<string>): { rows: UnusedRow[]; checked: number; stopped: boolean } {
  // The importers of one file at a time, as importEdges finds them: a C# `using` imports every file of a namespace, millions of edges in all, read one file between deadline checks (#845).
  const importers = db.prepare(`select fa.path from assertion a join file fa on fa.id = a.source_id
      where a.target_id = @file and a.type = 'imports' and a.resolution = 'resolved' and a.source_kind = 'file' and a.target_kind = 'file' and fa.id <> @file
    union all select fa.path from assertion_candidate c join assertion a on a.id = c.assertion_id
      join file fa on fa.id = (case a.source_kind when 'file' then a.source_id else (select file_id from symbol where id = a.source_id) end)
      where c.symbol_id in (select id from symbol where file_id = @file and kind = 'module') and a.type = 'imports' and a.resolution = 'candidate' and fa.id <> @file`).pluck()
  const usedFrom = db.prepare(`select distinct f.path from symbol d join edge e on e.dst = d.id and e.resolution = 'resolved' and e.type in (${marks(USE_TYPES.length)})
    join symbol s on s.id = e.src join file f on f.id = s.file_id where d.file_id = ? and s.file_id <> d.file_id`)
  // A file a deploy file names by path, a Dockerfile's COPY or a job's run: line, is used (FR2240 scenario 5).
  const named = new Set((db.prepare("select distinct f.path from assertion a join file f on f.id = a.target_id where a.target_kind = 'file' and a.resolution = 'resolved' and a.type in ('runs', 'references')").all() as Array<{ path: string }>).map((r) => r.path))
  const out: UnusedRow[] = []
  let checked = 0, stopped = false
  for (const m of db.prepare(`select s.id, s.kind, s.name, s.qualified_name, f.path, s.start_line as line, f.id as file_id from symbol s join file f on f.id = s.file_id
    where s.kind = 'module' and f.disposition = 'indexed' and ${UNDER}${notGenerated(o.includeGenerated)} order by f.path`).all(o.pathPrefix ?? '') as Array<Omit<UnusedRow, 'group'> & { file_id: string }>) {
    const { file_id, ...row } = m
    if (o.deadline !== undefined && Date.now() > o.deadline) { stopped = true; break }
    if (!o.includeTests && isTestPath(m.path)) continue
    checked++
    if (named.has(m.path)) continue
    if (STORY_FILE.test(m.path)) { out.push({ ...row, group: 'reachable_only_by', by: 'framework' }); continue }
    const from = [...(importers.all({ file: file_id }) as string[]), ...(usedFrom.all(file_id, ...USE_TYPES) as Array<{ path: string }>).map((r) => r.path)]
    if (from.some((p) => o.includeTests || !isTestPath(p))) continue
    out.push(from.length ? { ...row, group: 'reachable_only_by', by: 'test' } : pub.has(m.path) ? { ...row, group: 'reachable_only_by', by: 'public_export' } : { ...row, group: 'unused' })
  }
  return { rows: out, checked, stopped }
}

/** The files a package's public surface holds: the entries its manifest names, and what they re-export, transitively. */
function publicFiles(db: Database.Database, store: EvidenceStore): Set<string> {
  const entries = manifestEntries(db, store).filter((m) => m.kind !== 'bin' && m.file).map((m) => m.file!)
  const reexports = new Map<string, string[]>()
  if (entries.length) for (const e of importEdges(db, { kind: 're_export' })) push(reexports, e.from, e.to)
  const seen = new Set(entries), queue = [...entries]
  while (queue.length) for (const to of reexports.get(queue.pop()!) ?? []) if (!seen.has(to)) { seen.add(to); queue.push(to) }
  return seen
}

// ---------- hubs ----------
export type Hub = { id: string; kind: string; name: string; qualified_name: string; path: string; line: number; fan_in: number; fan_out: number; betweenness?: number } & Partial<Record<Metric, number>>

/**
 * The most depended-on symbols: by fan_in (distinct symbols that use one through a resolved relationship), fan_out (distinct symbols one
 * uses), betweenness (shortest use paths through one, Brandes; sampled from evenly spaced sources on a large graph), or one function metric
 * (FR2302), most first, of the functions with at least `minFanIn` users.
 */
export function findHubs(db: Database.Database, o: { top: number; by: 'fan_in' | 'fan_out' | 'betweenness' | Metric; minFanIn?: number; kinds?: string[]; pathPrefix?: string; includeTests: boolean; includeGenerated: boolean; deadline: number }): { hubs: Hub[]; sampled: number | null; timedOut: boolean } {
  const testFilter = o.includeTests ? '' : ` and not pm_is_test(fs.path, ${rolesSql(db, 'ss')}) and not pm_is_test(fd.path, ${rolesSql(db, 'sd')})`
  const pairs = db.prepare(`select distinct e.src, e.dst from edge e join symbol ss on ss.id = e.src join file fs on fs.id = ss.file_id join symbol sd on sd.id = e.dst join file fd on fd.id = sd.file_id
    where e.resolution = 'resolved' and e.src <> e.dst and e.type in (${marks(USE_TYPES.length)})${testFilter}`).all(...USE_TYPES) as Array<{ src: string; dst: string }>
  const fanIn = new Map<string, number>(), fanOut = new Map<string, number>(), adj = new Map<string, string[]>()
  for (const p of pairs) {
    fanIn.set(p.dst, (fanIn.get(p.dst) ?? 0) + 1); fanOut.set(p.src, (fanOut.get(p.src) ?? 0) + 1)
    push(adj, p.src, p.dst)
  }
  let score: Map<string, number>, sampled: number | null = null, timedOut = false
  const metric = (METRICS as readonly string[]).includes(o.by) ? o.by as Metric : null
  if (o.by === 'betweenness') ({ score, sampled, timedOut } = betweenness(adj, o.deadline))
  else if (metric) score = new Map(hasMetrics(db) ? (db.prepare(`select s.id, s.${metric} as n from symbol s join file f on f.id = s.file_id where s.${metric} is not null${o.includeTests ? '' : ` and not pm_is_test(f.path, ${rolesSql(db)})`}`).all() as Array<{ id: string; n: number }>).map((r) => [r.id, r.n]) : [])
  else score = o.by === 'fan_in' ? fanIn : fanOut
  const kinds = o.kinds?.length ? new Set(o.kinds) : null
  const symbol = db.prepare(`select s.id, s.kind, s.name, s.qualified_name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.id = ?${notGenerated(o.includeGenerated)}`)
  const ranked = [...score].filter(([id, n]) => (metric ? (fanIn.get(id) ?? 0) >= (o.minFanIn ?? 0) : n > 0)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const hubs: Hub[] = []
  for (const [id, n] of ranked) {
    if (hubs.length >= o.top) break
    const s = symbol.get(id) as Omit<Hub, 'fan_in' | 'fan_out'> | undefined
    if (!s || (kinds && !kinds.has(s.kind)) || (o.pathPrefix && !s.path.startsWith(o.pathPrefix))) continue
    hubs.push({ ...s, fan_in: fanIn.get(id) ?? 0, fan_out: fanOut.get(id) ?? 0, ...(o.by === 'betweenness' ? { betweenness: Math.round(n * 100) / 100 } : metric ? { [metric]: n } : {}) })
  }
  // Equal scores are ordered by id inside the query; the answer orders them by name, so it reads the same across snapshots.
  hubs.sort((a, b) => (o.by === 'fan_in' ? b.fan_in - a.fan_in : o.by === 'fan_out' ? b.fan_out - a.fan_out : metric ? b[metric]! - a[metric]! : b.betweenness! - a.betweenness!) || (a.qualified_name < b.qualified_name ? -1 : a.qualified_name > b.qualified_name ? 1 : a.path < b.path ? -1 : 1))
  return { hubs, sampled, timedOut }
}

/** Most sources Brandes' algorithm starts from; a larger graph is sampled at evenly spaced sources and the scores scaled up. */
const MAX_SOURCES = 1000
function betweenness(adj: Map<string, string[]>, deadline: number): { score: Map<string, number>; sampled: number | null; timedOut: boolean } {
  const nodes = [...new Set([...adj.keys(), ...[...adj.values()].flat()])].sort()
  const step = Math.max(1, Math.ceil(nodes.length / MAX_SOURCES)), sources = nodes.filter((_, i) => i % step === 0)
  const score = new Map<string, number>()
  let done = 0
  for (const s of sources) {
    if (Date.now() > deadline) break
    const stack: string[] = [], pred = new Map<string, string[]>(), sigma = new Map([[s, 1]]), dist = new Map([[s, 0]]), queue = [s]
    for (let qi = 0; qi < queue.length; qi++) {
      const v = queue[qi]!
      stack.push(v)
      for (const w of adj.get(v) ?? []) {
        if (!dist.has(w)) { dist.set(w, dist.get(v)! + 1); queue.push(w) }
        if (dist.get(w) === dist.get(v)! + 1) { sigma.set(w, (sigma.get(w) ?? 0) + sigma.get(v)!); push(pred, w, v) }
      }
    }
    const delta = new Map<string, number>()
    while (stack.length) {
      const w = stack.pop()!
      for (const v of pred.get(w) ?? []) delta.set(v, (delta.get(v) ?? 0) + (sigma.get(v)! / sigma.get(w)!) * (1 + (delta.get(w) ?? 0)))
      if (w !== s) score.set(w, (score.get(w) ?? 0) + (delta.get(w) ?? 0) * step)
    }
    done++
  }
  return { score, sampled: step > 1 || done < sources.length ? done : null, timedOut: done < sources.length }
}
