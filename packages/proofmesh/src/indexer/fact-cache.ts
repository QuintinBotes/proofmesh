import fs from 'node:fs'
import path from 'node:path'
import { hardenDatabase } from '../core/busy.js'
import Database from 'better-sqlite3'
import { canonicalJson, sha256 } from '../core/hash.js'
import type { AnalyzeResponse, InitializeResponse } from '../core/generated.js'
import { EvidenceStore } from '../evidence/store.js'
import { check } from '../core/schemas.js'
import { AdapterProtocolError } from './adapter-host.js'

/** One file's answer to analyze: its symbols, the relationships sited in it, and its file result. */
export type FileFacts = { symbols: AnalyzeResponse['symbols']; relationships: AnalyzeResponse['relationships']; file_result: AnalyzeResponse['file_results'][number] | null }
type Unit = NonNullable<InitializeResponse['units']>[number]

/** Everything an adapter's per-file facts may depend on besides the files of their units (A16). */
export type KeyInputs = {
  repository: string
  adapter: unknown
  analysisMode: string
  config: unknown
  externalInputs: string[]
  configs: Array<{ path: string; hash: string }>
  sources: string[]
  units: Unit[] | undefined
  hashOf: (path: string) => string | undefined
}

/**
 * The cache key of each source file: the keys of every unit that lists it, where a unit's key covers its id, its files' contents, the
 * keys of the units it depends on, and the adapter's identity, configuration files and external inputs. A unit fingerprint can
 * replace the raw hashes for shared inputs; each member still keys its own raw content. The id lets an adapter name an
 * input that file contents cannot show, such as the set of module paths an import may resolve among. A file in no unit is keyed by every
 * source, so an adapter that declares no units reanalyses everything on any change.
 */
export function fileKeys(k: KeyInputs): Map<string, string> {
  const global = sha256(canonicalJson({ cache_format: 2, repository: k.repository, adapter: k.adapter, analysis_mode: k.analysisMode, config: k.config, external_inputs: k.externalInputs, configs: [...k.configs].sort((a, b) => (a.path < b.path ? -1 : 1)).map((c) => [c.path, c.hash]) }))
  const contents = (files: string[]) => [...new Set(files)].sort().map((p) => [p, k.hashOf(p) ?? null])
  const byId = new Map((k.units ?? []).map((u) => [u.id, u]))
  // Keys are memoised by id, so two units with one id would share the first one's key and replay one file's facts for another.
  if (byId.size !== (k.units ?? []).length) throw new AdapterProtocolError('two units have the same id')
  const unitKey = new Map<string, string>()
  const keyOf = (id: string, visiting: Set<string>): string => {
    const known = unitKey.get(id)
    if (known) return known
    const unit = byId.get(id)
    if (!unit) throw new AdapterProtocolError(`unit ${id} is named as a dependency but not declared`)
    if (visiting.has(id)) throw new AdapterProtocolError(`units depend on each other in a cycle through ${id}`)
    visiting.add(id)
    const files = unit.fingerprint === undefined ? contents(unit.files) : [...new Set(unit.files)].sort()
    const key = sha256(canonicalJson({ global, id, files, fingerprint: unit.fingerprint, depends_on: [...new Set(unit.depends_on ?? [])].sort().map((d) => keyOf(d, visiting)) }))
    visiting.delete(id)
    unitKey.set(id, key)
    return key
  }
  const unitsOfFile = new Map<string, string[]>()
  const fingerprinted = new Set<string>()
  for (const u of k.units ?? []) for (const f of u.files) {
    if (u.fingerprint !== undefined) fingerprinted.add(f)
    unitsOfFile.set(f, [...(unitsOfFile.get(f) ?? []), keyOf(u.id, new Set())])
  }
  const whole = sha256(canonicalJson({ global, files: contents(k.sources) }))
  return new Map(k.sources.map((p) => [p, sha256(canonicalJson({ path: p, units: [...(unitsOfFile.get(p) ?? [whole])].sort(), content: fingerprinted.has(p) ? k.hashOf(p) : undefined }))]))
}

/** Splits an analyze answer by file; a fact for a file that was not asked about would be cached under the wrong key, so it is refused. */
export function splitByFile(response: AnalyzeResponse, paths: string[]): Map<string, FileFacts> {
  const out = new Map<string, FileFacts>(paths.map((p) => [p, { symbols: [], relationships: [], file_result: null }]))
  const of = (p: string, what: string) => {
    const f = out.get(p)
    if (!f) throw new AdapterProtocolError(`analyze returned ${what} for ${p}, which it was not asked to analyse; facts that span files belong in the workspace answer`)
    return f
  }
  for (const s of response.symbols) of(s.path, 'a symbol').symbols.push(s)
  for (const r of response.relationships) of(r.site.path, 'a relationship').relationships.push(r)
  for (const fr of response.file_results) of(fr.path, 'a file result').file_result = fr
  return out
}

/** Reassembles per-file facts in file order, the order a clean index writes them, so incremental and clean seal the same rows. */
export function assemble(files: FileFacts[]): AnalyzeResponse {
  return {
    symbols: files.flatMap((f) => f.symbols),
    relationships: files.flatMap((f) => f.relationships),
    file_results: files.flatMap((f) => (f.file_result ? [f.file_result] : [])),
    diagnostics: [],
  }
}

export type ReplayFact = { adapter: string; path: string; input: string; content: string; object: string }

/** Validate a transferred file exactly as a live adapter batch, including ownership of every emitted site. */
export function validateReplay(bytes: Buffer, file: string): void {
  const facts = JSON.parse(bytes.toString('utf8')) as FileFacts
  if (!facts || (typeof facts.file_result !== 'object' || Array.isArray(facts.file_result)) || !Array.isArray(facts.symbols) || !Array.isArray(facts.relationships)) throw new AdapterProtocolError('invalid per-file facts')
  const response = assemble([facts])
  const problem = check('adapter-protocol/analyze.response.schema.json', response)
  if (problem) throw new AdapterProtocolError(problem)
  splitByFile(response, [file])
}

/** The sealed snapshot names immutable fact objects. Older snapshots have no replay metadata. */
export function replayFacts(db: Database.Database): ReplayFact[] {
  const row = db.prepare("select value from meta where key = 'replay_facts'").get() as { value: string } | undefined
  return row ? JSON.parse(row.value) : []
}

/** At most this much fact text is held parsed ahead of the batches that take it: the first files of a large repository, not all of them. */
const PRELOAD_BYTES = 128 * 1024 * 1024

/** Per-file analyze answers by key, in `<dataDir>/cache/facts.db`. Rows a published index of the repository did not use are pruned. */
export class FactCache {
  private readonly db: Database.Database
  private readonly objects: EvidenceStore
  /** The fsyncs each put starts: they run while analysis waits on its adapters, which the write and check stages after it never do (#624). */
  private syncing: Array<Promise<void>> = []

  constructor(dataDir: string) {
    this.objects = new EvidenceStore(dataDir)
    fs.mkdirSync(path.join(dataDir, 'cache'), { recursive: true })
    this.db = new Database(path.join(dataDir, 'cache', 'facts.db'))
    hardenDatabase(this.db)
    this.db.exec('create table if not exists fact (key text primary key, repository text not null, adapter text not null, facts text not null)')
  }

  private object(key: string): string | undefined {
    const row = this.db.prepare('select facts from fact where key = ?').get(key) as { facts: string } | undefined
    return row?.facts
  }

  /** Fact objects read, checked and parsed ahead of `get`, by object hash; each is taken once. */
  private readonly preloaded = new Map<string, FileFacts>()
  private preloading = false

  /**
   * Reads, checks and parses fact objects ahead of `get`, yielding between files: an index does this while its adapters load, so a patch
   * does not parse every unchanged file's facts after they have (#625). stopPreload() ends it; an object it did not reach is read by `get`.
   */
  async preload(objects: string[], budgetBytes = PRELOAD_BYTES): Promise<void> {
    this.preloading = true
    for (const hash of objects) {
      if (!this.preloading || budgetBytes <= 0) return
      const bytes = await fs.promises.readFile(this.objects.objectPath(hash)).catch(() => undefined)
      if (!this.preloading || !bytes || sha256(bytes) !== hash) continue
      this.preloaded.set(hash, JSON.parse(bytes.toString('utf8')) as FileFacts)
      budgetBytes -= bytes.length
    }
  }

  stopPreload(): void { this.preloading = false }

  get(key: string): FileFacts | undefined {
    const hash = this.object(key)
    const ready = hash ? this.preloaded.get(hash) : undefined
    if (ready) { this.preloaded.delete(hash!); return ready }
    const bytes = hash && this.objects.read(hash)
    return bytes && sha256(bytes) === hash ? JSON.parse(bytes.toString('utf8')) : undefined
  }

  /** Whether facts are cached under the key, without reading them. */
  has(key: string): boolean {
    const hash = this.object(key)
    return !!hash && this.objects.size(hash) !== undefined
  }

  async put(repository: string, adapter: string, rows: Array<[string, FileFacts]>): Promise<void> {
    const hashes = await this.objects.putAllLater(rows.map(([, facts]) => Buffer.from(JSON.stringify(facts))))
    const insert = this.db.prepare('insert or replace into fact (key, repository, adapter, facts) values (?, ?, ?, ?)')
    this.db.transaction(() => { rows.forEach(([key], i) => insert.run(key, repository, adapter, hashes[i])) })()
    const synced = this.objects.flush()
    synced.catch(() => {})
    this.syncing.push(synced)
  }

  /** Every object put so far is durable once this resolves. */
  async flush(): Promise<void> { await Promise.all([...this.syncing.splice(0), this.objects.flush()]) }

  snapshotRows(adapter: string, keys: Map<string, string>, hashes: Map<string, string>): ReplayFact[] {
    const rows: ReplayFact[] = []
    for (const [file, input] of keys) {
      const object = this.object(input), content = hashes.get(file)
      if (object && content && this.objects.size(object) !== undefined) rows.push({ adapter, path: file, input, content, object })
    }
    return rows
  }

  /** Only adopt facts for the same local source, adapter and dependency inputs. The archive reader validated the adapter protocol and site ownership. */
  adopt(repository: string, adapter: string, rows: ReplayFact[], local: Map<string, string>, producer: Map<string, string>, hashes: Map<string, string>): void {
    const insert = this.db.prepare('insert or ignore into fact (key, repository, adapter, facts) values (?, ?, ?, ?)')
    this.db.transaction(() => {
      for (const row of rows) {
        if (row.adapter !== adapter || row.content !== hashes.get(row.path) || row.input !== producer.get(row.path)) continue
        if (this.objects.size(row.object) === undefined) continue
        insert.run(local.get(row.path), repository, adapter, row.object)
      }
    })()
  }

  prune(repository: string, adapter: string, keep: Iterable<string>): void {
    this.db.transaction(() => {
      this.db.exec('create temp table if not exists keep (key text primary key); delete from keep')
      const add = this.db.prepare('insert or ignore into keep (key) values (?)')
      for (const key of keep) add.run(key)
      this.db.prepare('delete from fact where repository = ? and adapter = ? and key not in (select key from keep)').run(repository, adapter)
    })()
  }

  close(): void {
    this.stopPreload()
    this.preloaded.clear()
    this.db.close()
  }
}
