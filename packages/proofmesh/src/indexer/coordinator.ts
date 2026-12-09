import { isUtf8 } from 'node:buffer'
import { createHash, type Hash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import { canonicalJson, derivedId, sha256, sha256File } from '../core/hash.js'
import { ProofmeshError, storedMessage } from '../core/errors.js'
import { log } from '../core/log.js'
import type { AnalyzeResponse, InitializeResponse } from '../core/generated.js'
import { Catalog, type SnapshotRow } from '../meshstore/catalog.js'
import { acquireIndexLock, type HeldLock } from '../meshstore/index-lock.js'
import { changedKeys, trackChanges } from '../meshstore/delta.js'
import { analyseOnThread, checkpointOnThread, startValidation, type Validation } from './validate.js'
import { capturedFileHashes, cloneStagingStore, readThrough, READ_THROUGH_MAX_BYTES, createStagingStore, deferIndexes, faultPoint, FORMAT_VERSION, metaValue, openSnapshot, openStagingStore, restoreIndexes, sealAndPublish, sealedPath, stagingDir } from '../meshstore/snapshot.js'
import { CAPS, computeSummary, patchHubs, patchSample, patchUnresolved, unresolvedCounts, type SnapshotSummary } from '../query/summary.js'
import { fillAggregates } from '../query/overview.js'
import { readSql, warmAdapterSchemas } from '../core/schemas.js'
import { effectiveCodeowners, ownerRule, OWNERSHIP_VERSION, parseCodeowners, type OwnerRule } from './ownership.js'
import { EvidenceStore } from '../evidence/store.js'
import { assignRuns, manifestHash, unchangedSince, unstable } from './freshness.js'
import { bodyHasher, fillBodyHashes } from './body-hash.js'
import { type Measuring, METRICS_VERSION, startMetrics } from './metrics.js'
import { fileTerms, fileTermWriter, fillTerms, precomputeTerms, TERMS_VERSION } from './terms.js'
import { fillBlooms, precomputeBlooms } from './bloom.js'
import { idleWork } from './idle.js'
import { adapterBudget, AdapterBudgetError, adapterLastRead, AdapterProcess, AdapterProtocolError, PROTOCOL_VERSION } from './adapter-host.js'
import { warmAdapter, warmWanted } from './warm.js'
import { assemble, FactCache, fileKeys, replayFacts, splitByFile, type FileFacts, type ReplayFact } from './fact-cache.js'
import { effectiveScope } from './scope.js'
import { analysisConfig, checkoutCommit, discoverAsync, gitInfoAsync, type Discovered } from './discovery.js'
import { CONTRACT_NAME, isHtml, registryFor, templateUrls, type AdapterSpec, type Registry } from './languages.js'
import { dependencyFingerprint } from './dependency-fingerprint.js'
import { buildCensus } from './census.js'
import { aggregateFiles, changedGoSites, changedRows, dropUncited, settleRows, bySite, mergeDisambiguated, NotPatchable, planPatch, readSide, reownShared, writeSide, type PatchSide } from './patch.js'
import { GENERATED_POLICY } from './generated-vendored.js'
import { vendoredGoImports } from './vendored-imports.js'
import { constrain, RESOLUTION_VERSION, type Sym } from './constrained/index.js'
import { type EndpointSym, linkHttp, SEAMS_VERSION } from './seams-http.js'
import { isContract, linkSchemas, SCHEMA_SEAMS_VERSION } from './seams-schema.js'
import { ffiCensus, FFI_PRODUCER, FFI_SEAMS_VERSION, linkFfi } from './seams-ffi.js'
import { expandRawDdl, RAW_DDL_VERSION } from './raw-ddl.js'
import { cyclePairs, moduleCycles, patchPairs } from './module-cycles.js'
import { CLIENT_ADAPTERS, clientsFor } from './clients.js'
import { DOC_LINKS_VERSION, isDoc, resolveMentions, scanDoc, staleMentions, type Mention, type Stale } from './doc-links.js'
import { DOC_COMMENTS_VERSION, fillDocComments, type DocRef } from './doc-comments.js'
import { envFile, envRows, envStale, ENV_VARS_VERSION, envCandidate, isEnvDefiner, READ_LANGUAGES, reads, type EnvRow } from './env-vars.js'
import { capturedBytes, SECRETS_VERSION } from './secrets.js'

export type IndexResult = {
  snapshotId: string
  status: 'published' | 'unchanged'
  analysisMode: Mode
  counts: { discovered: number; indexed: number; excluded_by_rule: number; unsupported: number; failed: number; pending: number }
  /** Set when the run continued an interrupted one: how many analysis batches its checkpoint already held. */
  resumed?: { done: number; total: number }
  /** Source files whose cached facts were replayed because nothing they depend on changed, and files the adapters analysed (A16). */
  reuse?: { reused: number; analysed: number }
  /** Set when the snapshot was patched from the repository's newest one instead of built whole (#625). */
  patched?: true
  /** Why the snapshot was built whole although the repository had one to patch from; one line, never file contents. */
  built_whole?: string
  /** Set when an adapter died and `allowPartial` published what it had analysed: the adapters, and how many files are missing. */
  partial?: { adapters: string[]; missing: number; files: number }
  /** The commit indexed when one was named instead of the working tree. */
  commit?: string
  /** The largest resident set size each adapter process reached, in KiB, where it could be sampled. */
  adapterPeakRssKb: Record<string, number>
  /** Milliseconds per stage each adapter reported of its own work, for `index --timings`; empty for an adapter that reports none. */
  adapterPhaseMs: Record<string, Record<string, number>>
  /** The memory budget each adapter ran under, in MB, and whether a setting or the machine's size chose it. */
  adapterBudgets: Record<string, { mb: number; source: 'setting' | 'machine' }>
  /** Per adapter whose files the syntax tier read because it could not analyse them: how many files, and why (stored words, no adapter output). */
  fallbacks?: Array<{ adapter: string; files: number; reason: string }>
  /** Each time an adapter passed its memory budget and was started again, and what the host did about it. */
  memoryRestarts?: Array<{ adapter: string; budget_mb: number; peak_rss_mb: number | null; /** The budget was passed while loading the project; the peak is the load peak. */ at_load?: true; files: number; action: 'smaller_batches' | 'file_failed' | 'adapter_failed' }>
}
type Mode = 'no_execution' | 'trusted_build'
type Captured = Discovered & { hash: string }
type Rel = AnalyzeResponse['relationships'][number]
type NavigationKey = { extractor: string; stable_key: string }
type AdapterRun = { spec: AdapterSpec; sources: Discovered[]; configs: Discovered[]; process?: AdapterProcess; /** Set once the adapter has answered every batch and been asked to leave. */ closing?: Promise<void>; manifest?: InitializeResponse['adapter']; inputs?: string[]; mode: Mode; units?: InitializeResponse['units']; keys?: Map<string, string>; /** The key a file has when no other source is read with it: what a fallback decided by the file's own inputs is recorded with (#841). */ alone?: (path: string) => string; rekey?: (hashes: Map<string, string>) => Map<string, string>; entrySha256?: string; budgetMb?: number; budgetSource?: 'setting' | 'machine'; config?: Record<string, unknown>; unstartable?: AdapterBudgetError; /** The failure an adapter died with: files it has no cached facts for are not asked of it again. */ dead?: AdapterProtocolError; cap?: number; streak?: number; /** Why a fallback adapter could not start or answer workspace: it is not asked again, and its files go to the syntax tier. */ initFailure?: AdapterProtocolError; /** Extra processes of the same adapter that analyse a share of the files, once their project has loaded (`ready` says whether it did). */ helpers?: Array<{ proc: AdapterProcess; ready: Promise<boolean>; dead?: boolean; closing?: Promise<void> }> }
type Producer = { id: string; version: string; mode: Mode }
type Relationship = { rel: Rel; producer: Producer; qualified?: boolean }
const SEAMS = [FFI_PRODUCER, 'seams-http', 'seams-schema'], MENTIONS = ['doc-links', 'doc-comments']
/** The versions of this build's analysis that a snapshot's identity names; an imported snapshot must name the same (FR1082). */
export const analysisVersions = () => ({ format_version: FORMAT_VERSION, format_ddl: sha256(readSql(`snapshot-format/${FORMAT_VERSION}.sql`)), ownership: OWNERSHIP_VERSION, resolution: RESOLUTION_VERSION, seams: SEAMS_VERSION, schema_seams: SCHEMA_SEAMS_VERSION, ffi_seams: FFI_SEAMS_VERSION, raw_ddl: RAW_DDL_VERSION, doc_links: DOC_LINKS_VERSION, doc_comments: DOC_COMMENTS_VERSION, env_vars: ENV_VARS_VERSION, secrets: SECRETS_VERSION, metrics: METRICS_VERSION, terms: TERMS_VERSION, site_key: 'span' })

/** Import kinds, strongest first: a file that imports another both for its values and for its types depends on it at run time. */
const IMPORT_KINDS = ['static', 're_export', 'type_only']
/** The rowids a clean index leaves free before each file's symbols (and each by-site declaration), where a patch writes added symbols (#1278). */
const SYMBOL_GAP = 64

const BATCH = () => Number(process.env.PROOFMESH_INDEX_BATCH) || 200
/**
 * A batch's symbols, then its position facts, in one transaction as before, a file at a time with the event loop let run every few
 * milliseconds: the adapters' replies are read and their next chunks sent while it is written, not after (#624). The rows and their order
 * are those of one call: a file's symbols are keyed together (`stableKeys` groups by path), and a batch whose symbols are not in runs by
 * file is written in one call.
 */
export async function writeBatch(db: Database.Database, writer: Pick<FactWriter, 'symbols' | 'positionFacts'>, response: AnalyzeResponse, producer: Producer, done: () => void): Promise<void> {
  const files: Array<AnalyzeResponse['symbols']> = []
  for (const s of response.symbols) if (files.at(-1)?.[0]!.path === s.path) files.at(-1)!.push(s); else files.push([s])
  const symbols = new Set(files.map((f) => f[0]!.path)).size === files.length ? files : [response.symbols]
  let since = performance.now()
  const breathe = async () => { if (performance.now() - since >= 4) { await new Promise((resolve) => setImmediate(resolve)); since = performance.now() } }
  db.exec('begin')
  try {
    for (const part of symbols) { writer.symbols(part, producer); await breathe() }
    for (const file of response.file_results) { writer.positionFacts([file], producer); await breathe() }
    done()
    db.exec('commit')
  } catch (e) {
    if (db.inTransaction) db.exec('rollback')
    throw e
  }
}
/** The journal text of a batch, written a megabyte at a time: the bytes of `JSON.stringify(raw)` without one string and one buffer of the whole batch (#32). */
export function writeJournal(file: string, raw: AnalyzeResponse): void {
  const fd = fs.openSync(file, 'w')
  try {
    let text = '{'
    const put = (more: string) => { text += more; if (text.length >= 1 << 20) { fs.writeSync(fd, text); text = '' } }
    Object.entries(raw).forEach(([key, value], i) => {
      put(`${i ? ',' : ''}${JSON.stringify(key)}:`)
      if (!Array.isArray(value)) return put(JSON.stringify(value) ?? 'null')
      put('[')
      value.forEach((item, at) => put(`${at ? ',' : ''}${JSON.stringify(item) ?? 'null'}`))
      put(']')
    })
    fs.writeSync(fd, `${text}}`)
  } finally { fs.closeSync(fd) }
}

/**
 * How many processes of one adapter analyse files at once. A file's facts do not depend on which files the process analysed before it
 * (the TypeScript adapter builds every program and declaration in initialize), so a few extra processes that load the same project
 * each take a share of the chunks and the result is the same bytes in the same order. Only for a project big enough that loading it again
 * pays (PROOFMESH_ANALYSIS_POOL_MIN files, 150 by default). PROOFMESH_ANALYSIS_WORKERS sets the number, 1 for none; by default a quarter of the CPUs, at most 2.
 * Each process holds the project on its own, so the memory in use is that many times one adapter's.
 */
const analysisWorkers = (adapter: string, files: number): number => {
  const set = Number(process.env.PROOFMESH_ANALYSIS_WORKERS)
  const total = Number.isInteger(set) && set > 0 ? set : Math.min(2, Math.floor(os.availableParallelism() / 4))
  return adapter === 'typescript' && files >= (Number(process.env.PROOFMESH_ANALYSIS_POOL_MIN) || 150) ? Math.max(1, total) : 1
}
/** Files per `analyze` request: a batch is asked of the adapter in parts and written whole, so no reply or its journal text grows with the batch (#32). */
const ANALYZE_CHUNK = (spec: AdapterSpec) => Number(process.env.PROOFMESH_ANALYZE_CHUNK) || spec.chunk || 20
/** A test-only interval (the PROOFMESH_TEST_ prefix marks the seam), clamped so a stray value cannot stall or flood the host. */
export const testMs = (name: string, min: number, max: number): number | undefined => (Number(process.env[name]) ? Math.min(max, Math.max(min, Number(process.env[name]))) : undefined)
/** Files in a row that each pass the budget alone, after which the adapter's remaining files fail without another restart. */
const MAX_FILE_OVERRUNS = 20
const peakOf = (e: AdapterBudgetError) => ({ budget_mb: e.budgetMb, peak_rss_mb: e.peakRssKb ? Math.ceil(e.peakRssKb / 1024) : null, ...(e.atLoad ? { at_load: true as const } : {}) })
const stopHelpers = (run: AdapterRun) => { for (const h of run.helpers ??= []) { h.dead = true; h.closing ??= h.proc.shutdown() } }
const languagesOf = (run: AdapterRun) => [...run.spec.languages].join('+')

/**
 * Checkpoint bookkeeping inside the staging file, dropped before sealing. A batch is done when its row commits, in the same
 * transaction as its symbols; its full adapter response is journalled beside the file first, so a resumed run replays it.
 */
const RESUME_DDL = 'create table resume_meta (key text primary key, value text not null); create table resume_batch (adapter text not null, batch integer not null, primary key (adapter, batch));'

/** Facts written by one build of this writer are never continued by another. */
const writerBuild = () => sha256(fs.readFileSync(fileURLToPath(import.meta.url)))

function resumable(file: string): boolean {
  if (!fs.existsSync(file)) return false
  const db = openStagingStore(file)
  try {
    return (db.prepare("select value from resume_meta where key = 'writer'").get() as { value: string } | undefined)?.value === writerBuild()
  } catch {
    return false
  } finally {
    db.close()
  }
}
/**
 * The files the adapters read, as captured: one directory per repository kept from index to index, each file a hard link to its evidence object
 * (read only, and named by its content), so an index writes only the files whose content changed, and nothing is copied (#625). A file whose
 * inode is not its object's is written again; anything else in the directory, such as a restore's output, goes. An object is linked only
 * when no one can write it through the link: it has no write permission and the index does not run as root, who writes regardless; else
 * the file is a copy.
 */
export async function syncWorkspace(dir: string, files: Array<{ path: string; hash: string }>, store: EvidenceStore): Promise<void> {
  const want = new Map(files.map((f) => [f.path, f.hash]))
  if (fs.existsSync(dir)) {
    for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const file = path.join(e.parentPath, e.name)
      if (!e.isDirectory() && !want.has(path.relative(dir, file).split(path.sep).join('/'))) fs.rmSync(file, { force: true })
    }
  }
  const link = process.platform !== 'win32' && process.getuid?.() !== 0
  const links: Array<Promise<void>> = []
  for (const [p, hash] of want) {
    const target = path.join(dir, p), object = store.objectPath(hash)
    const there = fs.lstatSync(target, { throwIfNoEntry: false }), own = fs.statSync(object, { throwIfNoEntry: false })
    const readOnly = !!own && (own.mode & 0o222) === 0
    if (there && link && readOnly && there.ino === own.ino) continue
    if (there) fs.rmSync(target, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(target), { recursive: true })
    // A copy where a link cannot be made or would not be read only; never written through a link that is there, which is an evidence object.
    const copy = () => { fs.rmSync(target, { force: true }); fs.writeFileSync(target, store.read(hash)!) }
    // The links are made together on the thread pool: one at a time, a first index of 500 files waited about 0.12 s for them (#624).
    if (link && readOnly) links.push(fs.promises.link(object, target).catch(copy))
    else copy()
  }
  await Promise.all(links)
}

/** A failed adapter call as the index reports it: the adapter named once, and which adapters had finished, for the run report. */
const adapterFailure = (id: string, finished: string[], what: string, e: AdapterProtocolError, extra: Record<string, unknown> = {}) => {
  const say = (text: string) => (text.startsWith(`adapter ${id} `) ? text : `adapter ${id} ${what}: ${text}`)
  return new ProofmeshError('ADAPTER_UNSUPPORTED', say(e.message), { failed_adapter: id, completed_adapters: finished, stored_message: say(e.stored), ...extra })
}
/** What an adapter's batch becomes when the adapter died on it: every file `failed`, so the syntax tier takes it (FR313). */
const DIED = 'adapter_died'
const died = (path: string): FileFacts => ({ symbols: [], relationships: [], file_result: { path, status: 'failed', detail: DIED, capabilities: {} } })
const DISPOSITION: Record<Discovered['status'], string> = { capture: 'pending', excluded: 'excluded_by_rule', unsupported: 'unsupported', failed: 'failed' }
/** Every file row reports each capability separately (FR003): what its adapter reported, and `fill` for each it left out. */
const capabilities = (reported: Record<string, string>, fill: string) => canonicalJson({ ...Object.fromEntries(CAPS.map((k) => [k, fill])), ...reported })
const NOT_RUN = capabilities({}, 'not_run')
/** A file no adapter reads that is prose, data or binary by its census kind cannot import code, so its imports are unsupported rather than not run (#1297). */
const NO_IMPORTS = capabilities({ imports: 'unsupported' }, 'not_run')
const unreadCaps = (d: Discovered) => (d.status === 'unsupported' && ['prose', 'data', 'binary'].includes(d.census?.kind ?? '') ? NO_IMPORTS : NOT_RUN)
/** Workspace facts without the places they cite: a fact in an unchanged file keeps its place, and a patch writes again those in the files it re-analyses (#829). */
const placeless = (ws: AnalyzeResponse) => ({
  symbols: ws.symbols.map(({ range: _, ...s }) => ({ ...s, detail: s.detail && { ...s.detail, overloads: s.detail.overloads?.length } })),
  relationships: ws.relationships.map(({ site, sites, ...r }) => ({ ...r, site: site.path, sites: sites?.length })),
  file_results: ws.file_results,
})

/**
 * An ORM site (#612, #801): a `references` row from a method to the entity it loads or writes. Its facts live in the method's own file, which a
 * patch rewrites, and the query layer reads them from the rows; only the sites of files that did not change must be as they were (#955).
 */
const ORM_RULES = new Set(['efcore_site', 'linq2db_site'])
const isOrmSite = (r: AnalyzeResponse['relationships'][number]): boolean => r.type === 'references' && ORM_RULES.has((r.detail as { rule?: string } | undefined)?.rule ?? '')
/** The workspace facts but for ORM sites, and the sites of each file, one hash a file. */
const ormSplit = (ws: AnalyzeResponse): { core: string; sites: Record<string, string> } => {
  const by = new Map<string, ReturnType<typeof placeless>['relationships']>()
  for (const r of placeless({ ...ws, symbols: [], file_results: [], relationships: ws.relationships.filter(isOrmSite) }).relationships) by.set(r.site, [...(by.get(r.site) ?? []), r])
  const facts = placeless({ ...ws, relationships: ws.relationships.filter((r) => !isOrmSite(r)) })
  return { core: sha256(canonicalJson(facts)), sites: Object.fromEntries([...by].map(([p, rs]) => [p, sha256(canonicalJson(rs)).slice(0, 16)])) }
}

/** write is relationship resolution; initialize and analyze name the adapter. */
export type Progress = { phase: 'discover' | 'capture' | 'prepare' | 'initialize' | 'analyze' | 'write' | 'check' | 'seal'; stage?: string; adapter?: string; /** The languages the adapter analyses, during its own phases. */ language?: string; done: number; total: number; plan?: { mode: 'incremental' | 'full'; analyse: number; reuse: number; budget_mb: number; budget_source: 'setting' | 'machine' } }

/**
 * registry: the conformance kit indexes with the adapter it checks first; everything else uses the data directory's own.
 * rev: a commit to index instead of the working tree. Its snapshot becomes current like any other, unless keepCurrent and the repository has one.
 */
export async function indexRepository(...args: Parameters<typeof indexOnce>): Promise<IndexResult> {
  try {
    return await indexOnce(...args)
  } catch (e) {
    if (!(e instanceof NotPatchable)) throw e
    // A patch found unsound once the files were analysed: their facts are cached now, so the whole build re-analyses nothing.
    log('debug', 'snapshot not patched; building it whole', { reason: e.message })
    const [dataDir, repo, onProgress, registry, rev, keepCurrent, lock] = args
    // The plan the attempt announced stands: what this build replays from the cache is what the attempt analysed.
    const progress = onProgress && e.reuse ? (p: Progress) => onProgress({ ...p, plan: undefined }) : onProgress
    return indexOnce(dataDir, repo, progress, registry, rev, keepCurrent, { ...lock, whole: true, reuse: e.reuse, why: e.message })
  }
}

async function indexOnce(dataDir: string, repoIdOrPath: string, onProgress?: (p: Progress) => void, registry?: Registry, rev?: string, keepCurrent = false, lock: { wait?: boolean; onNotice?: (line: string) => void; onWait?: () => void; signal?: AbortSignal; /** Publish what was analysed when an adapter dies, the files it did not reach failed with `adapter_died` (FR340). */ allowPartial?: boolean; /** Called with the outcome while the index lock is still held, so a job row written here is final before anyone can see the lock free (FR740). */ onSettled?: (outcome: { result: IndexResult } | { error: unknown }) => void; /** Build the snapshot whole, never by patching the previous one. */ whole?: boolean; /** Why the patch was given up, for the index to report. */ why?: string; /** What the patch given up for this build analysed: this build re-analyses nothing it did, so the index reports that. */ reuse?: IndexResult['reuse'] } = {}): Promise<IndexResult> {
  const catalog = Catalog.open(dataDir)
  let held: HeldLock | undefined
  let outcome: { result: IndexResult } | { error: unknown } | undefined
  const settle = (result: IndexResult) => { outcome = { result }; return result }
  const progress = (p: Progress) => onProgress?.(p)
  let runs: AdapterRun[] = []
  const early = new Map<string, AdapterProcess>()
  /** A first index's helper processes, started with its adapters once the files are assigned; startHelpers takes them before starting more. */
  const spare = new Map<string, AdapterProcess[]>()
  const finished: string[] = []
  let jobDir: string | undefined
  let cache: FactCache | undefined
  try {
    const repo = catalog.repository(repoIdOrPath)
    // One index per repository at a time; indexes of other repositories run beside this one.
    held = await acquireIndexLock(dataDir, repo.id, repo.name, lock)
    jobDir = path.join(dataDir, 'staging', `job-${process.pid}-${Date.now()}`)
    // A commit is read from git objects into a private tree under jobDir; the registered working tree is never touched.
    const checkout = rev ? await checkoutCommit(repo.root, rev, path.join(jobDir, 'commit')) : undefined
    const root = checkout?.tree ?? repo.root
    const store = new EvidenceStore(dataDir)
    const requestedMode: Mode = catalog.activeTrust(repo.id) ? 'trusted_build' : 'no_execution'
    registry ??= registryFor(dataDir, repo.id)
    // The adapters the current snapshot used start now and load while the files are discovered and captured (#625); one this index does not use is stopped.
    const last = catalog.currentSnapshot(repo.id)
    let lastAdapters: string[] = []
    try { lastAdapters = last?.state === 'published' ? (JSON.parse(metaValue(catalog, last, 'adapters') ?? '[]') as Array<{ id: string }>).map((a) => a.id) : [] } catch { /* none start early */ }
    for (const spec of registry.specs) {
      // A warm adapter is reached or started once discovery shows work to analyse, so an unchanged tree starts none (#1230).
      if (!lastAdapters.includes(spec.id) || !spec.entry() || (spec.warm && warmWanted())) continue
      // An extension that fails its check stops the index only if the adapter is used, as before: that adapter is started later, and checked then.
      try { catalog.verifyExtensions(spec.id) } catch { continue }
      const mb = adapterBudget(catalog.adapterConfig(repo.id, spec.id)).mb
      early.set(spec.id, new AdapterProcess(spec.entry()!, undefined, testMs('PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS', 50, 2000), spec.id, undefined, mb))
      log('debug', 'adapter started before discovery', { adapter: spec.id })
    }
    progress({ phase: 'discover', done: 0, total: 0 })
    // A checked-out commit holds tracked files only, and git never ignores a tracked file (A19).
    // The walk lets the event loop run, so a signal, the heartbeat and a cancel are seen during it, and it reports the files found (FR370, FR371).
    // The scope that applies to this tree is part of the snapshot's identity: a change to it is a different snapshot (#886).
    const scope = effectiveScope(root, registry.scope)
    const discovered = await discoverAsync(root, registry, checkout ? () => false : undefined, { onFound: (done) => progress({ phase: 'discover', done, total: 0 }), signal: lock.signal })

    // The snapshot's git facts are read while the files are captured and the adapters load; after discovery, which bounds its own git child (FR372).
    const gitFacts = checkout ? Promise.resolve(checkout.git) : gitInfoAsync(repo.root)
    // Which adapter reads which file, and so each file's status, is settled in one place the freshness check shares (#1070).
    const { runs: assigned, owner, canFallBack, syntaxSpec, handoffs } = assignRuns(discovered, registry)
    // A fallback as the job result and the CLI line give it: an unavailable adapter also says what is missing and where it was looked for (FR385).
    // The snapshot meta and the file rows keep the bare reason, which is the same on every machine.
    const said = ({ adapter, files, reason, kind }: { adapter: string; files: number; reason: string; kind: string }) => {
      const missing = kind === 'unavailable' ? registry!.specs.find((s) => s.id === adapter)?.missing?.() : undefined
      return { adapter, files, reason: missing ? `${reason} (${missing})` : reason }
    }
    runs = assigned.map((r) => ({ ...r, mode: 'no_execution' as Mode }))
    runs = runs.filter((r) => r.sources.length && r.spec.entry())
    // The budget is a setting of the host, not an input of the adapter's facts, so it stays out of the configuration the adapter and the cache keys see.
    for (const run of runs) {
      const { adapter_memory_mb: setting, ...config } = catalog.adapterConfig(repo.id, run.spec.id)
      // Declared clients (#622): the rules registered for the repository and those of its own file join the configuration, and so snapshot identity.
      const clients = CLIENT_ADAPTERS.includes(run.spec.id) ? clientsFor(root, repo.name, config.clients) : []
      run.config = clients.length ? { ...config, clients } : config
      const budget = adapterBudget({ adapter_memory_mb: setting })
      run.budgetMb = budget.mb
      run.budgetSource = budget.source
    }
    // A first index starts its adapters, and the helpers that share their files, once the files are assigned: they load while the files are captured and linked (#624).
    if (!last) for (const run of runs) {
      if (early.has(run.spec.id)) continue
      try { catalog.verifyExtensions(run.spec.id) } catch { continue }
      const start = () => new AdapterProcess(run.spec.entry()!, undefined, testMs('PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS', 50, 2000), run.spec.id, undefined, run.budgetMb)
      // A warm adapter (#625) is reached or started here too, so the first index leaves one for the next.
      const warm = run.spec.warm && warmWanted() ? await warmAdapter(dataDir, repo.id, run.spec.id, run.spec.entry()!, run.budgetMb) : undefined
      early.set(run.spec.id, warm ? new AdapterProcess(run.spec.entry()!, undefined, testMs('PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS', 50, 2000), run.spec.id, undefined, run.budgetMb, warm) : start())
      spare.set(run.spec.id, Array.from({ length: analysisWorkers(run.spec.id, run.sources.length) - 1 }, start))
    }

    progress({ phase: 'capture', done: 0, total: discovered.length })
    const captured: Captured[] = []
    // Adapters count bytes on decoded text, so a file that is not UTF-8 would get ranges off its bytes: it is captured but failed alone, unread (FR780).
    const notUtf8 = new Set<string>()
    // Markdown docs no adapter reads stay unsupported, but their text is kept: their mentions are evidence, and an edit to one indexes again (FR826).
    const docs: Array<{ path: string; hash: string; generated?: true }> = []
    // Files no adapter reads that define environment variables: only their names are kept, in a copy with every other byte blanked (FR2263).
    const envFiles: Array<{ path: string; hash: string; defs: NonNullable<ReturnType<typeof envFile>>['defs'] }> = []
    // Files with a credential overwritten in their captured copy, and how many spans each rule took; never a value (FR9400 to FR9408).
    const redacted: Record<string, Record<string, number>> = {}
    // The HTML files some source names as a templateUrl: the only ones whose edit can change a TypeScript fact (#938, FR9860).
    const templated = new Set<string>()
    // Each file's status as it was read, so the check after analysis need not hash again a file no write has touched since (#625).
    const statted = new Map<string, fs.BigIntStats>(), captureStart = Date.now()
    const readAt = (p: string) => {
      const fd = fs.openSync(path.join(root, p), 'r')
      try { statted.set(p, fs.fstatSync(fd, { bigint: true })); return fs.readFileSync(fd) } finally { fs.closeSync(fd) }
    }
    const capture = (d: Discovered) => { const c = capturedBytes(d.path, d.language, readAt(d.path)); if (Object.keys(c.rules).length) redacted[d.path] = c.rules; return c.bytes }
    for (const [i, d] of discovered.entries()) {
      if (i && i % 1000 === 0) progress({ phase: 'capture', done: i, total: discovered.length })
      if (isDoc(d)) docs.push({ path: d.path, hash: store.put(capture(d), 'later'), ...(d.generated ? { generated: d.generated } : {}) })
      else if (isEnvDefiner(d) || (d.status === 'capture' && d.language === 'deploy' && envCandidate(d.path))) { const e = envFile(d.path, readAt(d.path)); if (e) envFiles.push({ path: d.path, hash: store.put(e.blob, 'later'), defs: e.defs }) }
      if (d.status !== 'capture') continue
      const bytes = capture(d)
      if (d.role === 'source') for (const t of templateUrls(d.path, bytes)) templated.add(t)
      if (d.role !== 'registry' && !isUtf8(bytes)) notUtf8.add(d.path)
      captured.push({ ...d, hash: store.put(bytes, 'later') })
    }
    // The captured objects are made durable while the adapters run, and before the snapshot that cites them is sealed.
    const durable = store.flush()
    durable.catch(() => {})
    for (const run of runs) { run.sources = run.sources.filter((d) => !notUtf8.has(d.path)); run.configs = run.configs.filter((d) => !notUtf8.has(d.path)) }
    runs = runs.filter((r) => r.sources.length)
    progress({ phase: 'capture', done: discovered.length, total: discovered.length })
    // What follows capture has its own stage line: a crash must show where it stopped, not only that capture had ended.
    progress({ phase: 'prepare', done: 0, total: 0 })
    const hashOf = new Map([...envFiles, ...captured, ...docs].map((c) => [c.path, c.hash]))
    const capturedAt = new Map(captured.map((c) => [c.path, c]))
    // A build manifest is a source of the build adapter, and still configuration as evidence (FR129).
    const configPaths = new Set(captured.filter((c) => c.role === 'config' || (c.role === 'source' && (c.language === 'deploy' || registry!.manifestLanguage(path.posix.basename(c.path))) && !CONTRACT_NAME.test(c.path))).map((c) => c.path))
    const manifest = manifestHash(discovered, (p) => hashOf.get(p))

    // FR-004 (#31): the packages the adapters would read are fingerprinted without them (lockfile plus each direct dependency's installed version),
    // so an index whose every input equals the current snapshot's answers `unchanged` before any adapter starts. A changed fingerprint is a full build.
    const dependencies = dependencyFingerprint(root, repo.root)
    const earlyKey = sha256(canonicalJson({ repository: repo.id, manifest, dependencies, node: process.version, mode: requestedMode, versions: analysisVersions(), config: { ...analysisConfig(scope), generated_policy: GENERATED_POLICY },
      adapters: runs.map((r) => ({ id: r.spec.id, entry: r.spec.sha256 ?? (() => { try { return sha256File(r.spec.entry()!) } catch { return 'not_started' } })(), config: { ...r.config, ...r.spec.config?.() }, budget: r.budgetMb, files: [...r.sources, ...r.configs].map((c) => [c.path, hashOf.get(c.path)]) })) }))
    const head = catalog.currentSnapshot(repo.id)
    const headMeta = head?.state === 'published' && !catalog.imported(head.id) ? (k: string) => metaValue(catalog, head, k) : undefined
    const headFallbacks = headMeta ? (JSON.parse(headMeta('fallbacks') ?? '{"handoffs":[]}') as { handoffs: Array<{ adapter: string; files: number; reason: string; kind: string }> }).handoffs : []
    if (head && headMeta && headMeta('early_key') === earlyKey && headMeta('partial') === undefined && !headFallbacks.some((h) => h.kind === 'failed')) {
      log('debug', 'unchanged before any adapter started', { snapshot: head.id })
      return settle({ snapshotId: head.id, status: 'unchanged', analysisMode: headMeta('analysis_mode') as Mode, counts: countDispositions(discovered.map((d) => (d.status === 'capture' ? 'indexed' : DISPOSITION[d.status]))), commit: checkout?.git.commit, adapterPeakRssKb: {}, adapterPhaseMs: {}, adapterBudgets: Object.fromEntries(runs.map((r) => [r.spec.id, { mb: r.budgetMb!, source: r.budgetSource! }])), ...(headFallbacks.length ? { fallbacks: headFallbacks.map(said) } : {}) })
    }

    // The repository's index lock is held, so no other index uses its workspace.
    const workspace = path.join(dataDir, 'staging', 'workspace', repo.id)
    await syncWorkspace(workspace, captured.filter((c) => !notUtf8.has(c.path)), store)
    const memoryRestarts: NonNullable<IndexResult['memoryRestarts']> = []
    // Every adapter loads its project at once, so the stage waits on the slowest and not on the sum (`--timings` charges the wait to the last adapter's initialize stage).
    type Share = { directory: string; part: number; parts: number }
    const request = (run: AdapterRun, share?: Share): Parameters<AdapterProcess['initialize']>[0] => ({
      // External inputs such as installed packages are read from the registered working tree, also for a commit.
      protocol_version: PROTOCOL_VERSION, workspace, repository_root: repo.root, analysis_mode: requestedMode,
      files: [...run.sources, ...run.configs].map((c) => ({ path: c.path, content_hash: hashOf.get(c.path)!, language: c.language! })),
      config: { ...run.config, ...run.spec.config?.(), ...(share ? { declaration_share: share } : {}) },
      // Kept with the staging workspace, out of backups: what an adapter keeps there only saves it work, and never changes a fact (#687).
      store_directory: path.join(dataDir, 'staging', 'store', repo.id, run.spec.id),
    })
    /** Extra adapter processes that analyse a share of the files (see analysisWorkers), each loading the same project; one that cannot is left out. */
    const startHelpers = (run: AdapterRun, files: number, share?: Share) => {
      if (run.helpers) return
      run.helpers = Array.from({ length: analysisWorkers(run.spec.id, files) - 1 }, (_, i) => {
        const proc = spare.get(run.spec.id)?.shift() ?? new AdapterProcess(run.spec.entry()!, undefined, testMs('PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS', 50, 2000), run.spec.id, undefined, run.budgetMb)
        return { proc, ready: proc.initialize(request(run, share && { ...share, part: i + 1 })).then(() => true, () => false) }
      })
      if (run.helpers.length) log('debug', 'analysis helpers started', { adapter: run.spec.id, helpers: run.helpers.length, files })
    }
    // A warm adapter the last snapshot did not use, as on a repository's first index, is reached or started now (#625).
    if (warmWanted()) for (const run of runs) {
      if (!run.spec.warm || early.has(run.spec.id)) continue
      const warm = await warmAdapter(dataDir, repo.id, run.spec.id, run.spec.entry()!, run.budgetMb)
      if (warm) early.set(run.spec.id, new AdapterProcess(run.spec.entry()!, undefined, testMs('PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS', 50, 2000), run.spec.id, undefined, run.budgetMb, warm))
    }
    // The adapter the host waits on: another adapter's initialize progress is held until the host waits on it, so the wait is charged to
    // the adapter that takes it, not to whichever adapter last said where its load is (#625).
    let waitingOn = runs[0]?.spec.id
    const heldInit = new Map<string, Progress>()
    const started = runs.map((run) => {
      catalog.verifyExtensions(run.spec.id)
      run.process = early.get(run.spec.id) ?? new AdapterProcess(run.spec.entry()!, undefined, testMs('PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS', 50, 2000), run.spec.id, undefined, run.budgetMb)
      early.delete(run.spec.id)
      const initialization = { phase: 'initialize', adapter: run.spec.id, language: languagesOf(run) } as const
      progress({ ...initialization, done: 0, total: run.sources.length + run.configs.length })
      // A repository indexed for the first time analyses every file, so its helpers load beside the first adapter instead of after it.
      // They share out the declaration pass there, each replaying what the others worked out (#624).
      const parts = head ? 1 : analysisWorkers(run.spec.id, run.sources.length)
      const share = parts > 1 ? { directory: fs.mkdtempSync(path.join(dataDir, 'staging', 'share-')), part: 0, parts } : undefined
      if (!head) startHelpers(run, run.sources.length, share)
      const answered = run.process.initialize(request(run, share), (p) => { if (waitingOn === run.spec.id) progress({ ...initialization, ...p }); else heldInit.set(run.spec.id, { ...initialization, ...p }) }).catch((e) => {
        // An adapter that cannot even start within its budget fails its own files, rather than the index; asking it again would pass the same budget.
        if (e instanceof AdapterBudgetError) { run.unstartable = e; memoryRestarts.push({ adapter: run.spec.id, ...peakOf(e), files: run.sources.length, action: 'adapter_failed' }); return undefined }
        // A fallback adapter that cannot start gives its files to the syntax tier; every later call of it fails with the same reason.
        if (e instanceof AdapterProtocolError && (canFallBack(run.spec) || lock.allowPartial)) { run.initFailure = e; return undefined }
        throw e instanceof AdapterProtocolError ? adapterFailure(run.spec.id, finished, 'failed to initialize', e) : e
      })
      if (share) void Promise.allSettled([answered, ...run.helpers!.map((h) => h.ready)]).then(() => fs.rmSync(share.directory, { recursive: true, force: true }))
      return { run, answered: answered.then((init) => ({ init }), (error: unknown) => ({ error })) }
    })
    for (const p of [...early.values(), ...[...spare.values()].flat()]) p.discard()
    early.clear()
    spare.clear()
    // The adapters take their time to load the project; the validators for what they send are compiled meanwhile (#625).
    warmAdapterSchemas()
    // And the terms of the captured files are worked out, for the rows a whole build writes later (#624).
    const readyTerms = precomputeTerms(captured.filter((c) => !notUtf8.has(c.path)), (h) => store.read(h), Promise.all(started.map((s) => s.answered))).catch(() => undefined)
    // Then their content filters, which the search-term stage would otherwise build one file after another (#624).
    const readyBlooms = readyTerms.then(() => precomputeBlooms(captured.filter((c) => !notUtf8.has(c.path)).map((c) => c.hash), (h) => store.read(h), Promise.all(started.map((s) => s.answered)))).catch(() => undefined)
    // While the adapters load, the cached facts of the files whose content the current snapshot already had are read ahead (#625).
    cache = new FactCache(dataDir)
    if (headMeta) {
      let replayed: ReplayFact[] = []
      try { replayed = JSON.parse(headMeta('replay_facts') ?? '[]') as ReplayFact[] } catch { /* nothing is read ahead */ }
      void cache.preload(replayed.filter((r) => runs.some((run) => run.spec.id === r.adapter) && hashOf.get(r.path) === r.content).map((r) => r.object))
    }
    for (const { run, answered } of started) {
      waitingOn = run.spec.id
      progress(heldInit.get(run.spec.id) ?? { phase: 'initialize', adapter: run.spec.id, language: languagesOf(run), done: 0, total: run.sources.length + run.configs.length })
      const settled = await answered
      if ('error' in settled) throw settled.error
      const init = settled.init
      if (!init) { run.manifest = { id: run.spec.id, version: run.unstartable ? 'not_started' : 'failed_to_initialize', protocol_version: PROTOCOL_VERSION, languages: [...run.spec.languages], toolchain: {} }; run.inputs = []; continue }
      run.manifest = init.adapter
      run.inputs = [...(init.external_inputs ?? [])].sort()
      run.mode = init.analysis_mode ?? 'no_execution'
      run.units = init.units
      if (run.mode === 'trusted_build' && requestedMode !== 'trusted_build') throw new ProofmeshError('TRUST_REQUIRED', `adapter ${run.spec.id} asked to evaluate builds without a trust grant`)
    }
    // The external inputs an adapter read (packages, reference packs, type declarations) are part of identity (A2).
    // The adapter's own code is part of identity too: a rebuilt adapter that kept its version must not reuse facts or a snapshot (NFR004).
    for (const r of runs) r.entrySha256 = r.spec.sha256 ?? (r.initFailure ? 'not_started' : sha256File(r.spec.entry()!))
    const adapters = runs.map((r) => ({ ...r.manifest!, analysis_mode: r.mode, external_inputs: r.inputs ?? [], entry_sha256: r.entrySha256! })).sort((a, b) => (a.id < b.id ? -1 : 1))
    const analysisMode: Mode = adapters.some((a) => a.analysis_mode === 'trusted_build') ? 'trusted_build' : 'no_execution'
    const configs = Object.fromEntries(runs.map((r) => [r.spec.id, r.config!]))
    // Raising a budget must index again: a file the old budget failed is not the answer under the new one. Facts do not change with it.
    const budgets = Object.fromEntries(runs.map((r) => [r.spec.id, r.budgetMb!]))
    // site_key: an assertion is keyed by its site's span, not its start byte (#134), so a snapshot written the old way is not reused.
    const identity = { replay_version: 1, navigation_storage: 'referenced', repository_id: repo.id, manifest_hash: manifest, config_hash: sha256(canonicalJson({ ...analysisConfig(scope), generated_policy: GENERATED_POLICY, adapters: configs, adapter_memory_mb: budgets })), analysis_mode: analysisMode, adapters, ...analysisVersions() }
    // The fallbacks a published snapshot recorded. One made while analysing (an adapter died) is not a function of the inputs, so it is never the answer to a later index:
    // the identity takes a `retry` number past each such snapshot, and the adapter is asked again.
    const recorded = (id: string): Array<{ adapter: string; files: number; reason: string; kind: string }> => {
      const row = catalog.snapshot(id)
      if (row?.state !== 'published') return []
      return (JSON.parse(metaValue(catalog, row, 'fallbacks') ?? '{"handoffs":[]}') as { handoffs: Array<{ adapter: string; files: number; reason: string; kind: string }> }).handoffs
    }
    const wasPartial = (id: string): boolean => {
      const row = catalog.snapshot(id)
      if (row?.state !== 'published') return false
      return metaValue(catalog, row, 'partial') !== undefined
    }
    let retry = 0, identityJson = canonicalJson(identity)
    // A partial snapshot is not a function of the inputs either: the next index asks the adapter again, and the cache replays what finished.
    let snapshotId = `snap_${sha256(identityJson).slice(0, 24)}`
    while (catalog.imported(snapshotId) || recorded(snapshotId).some(h => h.kind === 'failed') || wasPartial(snapshotId)) {
      identityJson = canonicalJson({ ...identity, retry: ++retry })
      snapshotId = `snap_${sha256(identityJson).slice(0, 24)}`
    }
    const adapterBudgets = Object.fromEntries(runs.map((r) => [r.spec.id, { mb: r.budgetMb!, source: r.budgetSource! }]))
    const phases = () => Object.fromEntries(runs.flatMap((r) => (r.process && Object.keys(r.process.phaseMs).length ? [[r.spec.id, r.process.phaseMs]] : [])))
    const peaks = async () => {
      await Promise.all(runs.map((r) => r.closing))
      await Promise.all(runs.flatMap((r) => [r.process, ...(r.helpers ?? []).map((h) => h.proc)].map((p) => p?.sampleRss())))
      return Object.fromEntries(runs.flatMap((r) => { const peak = Math.max(0, ...[r.process, ...(r.helpers ?? []).map((h) => h.proc)].map((p) => p?.peakRssKb ?? 0)); return peak ? [[r.spec.id, peak]] : [] }))
    }

    const existing = catalog.snapshot(snapshotId)
    if (existing?.state === 'published') {
      if (catalog.currentSnapshot(repo.id)?.id !== snapshotId) catalog.publish(snapshotId, repo.id, existing.store_digest!, keepCurrent)
      return settle({ snapshotId, status: 'unchanged', analysisMode, counts: countDispositions(discovered.map((d) => (d.status === 'capture' ? 'indexed' : DISPOSITION[d.status]))), commit: checkout?.git.commit, adapterPeakRssKb: await peaks(), adapterPhaseMs: phases(), adapterBudgets, ...(recorded(snapshotId).length ? { fallbacks: recorded(snapshotId).map(said) } : {}) })
    }
    const previous = catalog.currentSnapshot(repo.id)
    const imported = previous && catalog.imported(previous.id)
    let replay: ReplayFact[] = []
    if (previous && imported) {
      const db = openSnapshot(catalog, previous)
      try { replay = replayFacts(db) } finally { db.close() }
    }
    const prepareKeys = (run: AdapterRun, config: Record<string, unknown>) => {
      const inputs = { adapter: { ...run.manifest, entry_sha256: run.entrySha256 }, analysisMode: run.mode, config,
        externalInputs: run.inputs ?? [], configs: run.configs.filter((c) => !isHtml(c.path) || templated.has(c.path)).map(c => ({ path: c.path, hash: hashOf.get(c.path)! })),
        sources: run.sources.map(s => s.path), units: run.units, hashOf: (p: string) => hashOf.get(p) }
      run.keys = fileKeys({ ...inputs, repository: repo.id })
      run.alone = (p) => fileKeys({ ...inputs, repository: repo.id, sources: [p] }).get(p)!
      if (run.spec.id === 'csharp' && run.units?.some((u) => u.fingerprint !== undefined)) {
        run.rekey = (hashes) => fileKeys({ ...inputs, repository: repo.id, hashOf: (p) => hashes.get(p) })
      }
      if (replay.length && imported) {
        const producer = fileKeys({ ...inputs, repository: imported.origin.repository_id })
        cache!.adopt(repo.id, run.spec.id, replay, run.keys, producer, hashOf)
      }
    }
    progress({ phase: 'prepare', stage: 'snapshot plan', done: 0, total: 0 })
    for (const run of runs) prepareKeys(run, configs[run.spec.id]!)
    catalog.beginStaging(snapshotId, repo.id, sha256(identityJson), analysisMode)
    const stagingFile = path.join(stagingDir(dataDir, snapshotId), 'snapshot.db')
    const resume = resumable(stagingFile)
    // Eligible TypeScript, Python, C#, Go, Java, Kotlin, PHP and Ruby edits patch a copy of the repository's newest snapshot (#31, #511, #625).
    // The copy is the repository's one whole sealed snapshot, which is the current one unless a revert made an older one current again.
    let patch: { base: SnapshotRow; adapter: string; files: Set<string>; meta: Map<string, string>; same: Map<string, string>; side: PatchSide; go: boolean; shared: Set<string>; fellBack: Set<string>; added: string[]; removed: string[] } | undefined
    const hasBySite = runs.some((r) => r.sources.some((s) => bySite(r.spec.id, s.path)))
    const earlier = [...(previous ? [previous] : []), ...catalog.publishedSnapshots(repo.id)]
    const skip = resume ? 'an interrupted index is resumed' : lock.whole ? lock.why ?? 'the patch was given up' : retry ? 'an earlier index of these inputs failed' : headMeta && headMeta('dependencies') !== dependencies ? 'the installed dependencies changed' : undefined
    const base = skip ? undefined : earlier.find((s) => fs.existsSync(sealedPath(dataDir, s.id)))
    // Reported when a snapshot existed to patch from and this one is built whole.
    let builtWhole: string | undefined = earlier.length ? skip ?? (base ? undefined : 'no earlier snapshot is kept whole') : undefined
    if (base && catalog.imported(base.id)) builtWhole = 'the newest snapshot was imported'
    if (base && !catalog.imported(base.id)) {
      const side = readSide(dataDir, base.id)
      if (!side) builtWhole = 'the newest snapshot has no patch record'
      if (side) readThrough(sealedPath(dataDir, base.id))
      const prev = side ? openSnapshot(catalog, base) : undefined
      try {
        const plan = prev && planPatch(prev, {
          identity, paths: discovered.map((d) => d.path), hashes: new Map(captured.map((c) => [c.path, c.hash])),
          docs: Object.fromEntries(docs.map((d) => [d.path, d.hash])), envFiles: Object.fromEntries(envFiles.map((e) => [e.path, e.hash])),
          runs: runs.map((r) => ({ id: r.spec.id, sources: r.sources.map((s) => s.path), keys: r.keys!, alone: r.alone, rekey: r.rekey, units: r.units, constrained: r.spec.id === 'python' && r.manifest?.toolchain?.pyright === 'off' })), cached: (key) => cache!.has(key), hasGoDigests: !!side?.relationships,
        })
        if (typeof plan === 'string') { builtWhole = plan; log('debug', 'snapshot not patched', { reason: plan }) }
        else if (plan) { patch = { base, ...plan, side: side! }; builtWhole = undefined; log('debug', 'patching snapshot', { from: base.id, files: plan.files.size }) }
      } finally {
        prev?.close()
      }
    }
    const db = resume ? openStagingStore(stagingFile) : patch ? cloneStagingStore(sealedPath(dataDir, patch.base.id), stagingFile) : createStagingStore(stagingFile)
    if (!resume && !patch) deferIndexes(db)
    // A whole build checks each row's CHECK constraints once, in validate's quick_check, not per insert: an IN list is built again for every row an insert writes (#624).
    if (!patch) db.pragma('ignore_check_constraints = ON')
    if (patch) trackChanges(db)
    // A patch's writes stay in the WAL until the seal folds them in once: a checkpoint every thousand pages wrote and synced the same hot pages again and again (#1253).
    if (patch) db.pragma('wal_autocheckpoint = 0')
    let analysed = false
    let measuring: Measuring | undefined
    let validation: Validation | undefined
    // A patch's log, copied into the file on threads beside the stages that follow its largest writes (checkpointOnThread).
    const checkpoints: Array<ReturnType<typeof checkpointOnThread>> = []
    const reuse = { reused: 0, analysed: 0 }
    try {
      // Memoised: the writer asks for a file's id and size once per fact, millions of times on a large repository.
      const fileIds = new Map<string, string>()
      const fileId = (p: string) => fileIds.get(p) ?? fileIds.set(p, derivedId('file', 24, repo.id, p)).get(p)!
      if (!resume) {
        // A patch is not resumed: its checkpoint tables are temporary.
        db.exec(patch ? RESUME_DDL.replace(/create table/g, 'create temp table') + 'delete from meta;' : RESUME_DDL)
        db.prepare("insert into resume_meta (key, value) values ('writer', ?)").run(writerBuild())
        const git = await gitFacts
        const insertMeta = db.prepare('insert into meta (key, value) values (?, ?)')
        for (const [k, v] of Object.entries({ format_version: FORMAT_VERSION, snapshot_id: snapshotId, repository_id: repo.id, identity: identityJson, analysis_mode: analysisMode, adapters: canonicalJson(adapters), git: canonicalJson(git), analysis_config: canonicalJson(analysisConfig(scope)), generated_policy: canonicalJson(GENERATED_POLICY), early_key: earlyKey, dependencies })) insertMeta.run(k, v)
        const insertFile = db.prepare('insert into file (id, path, content_hash, size, language, disposition, disposition_detail, capabilities) values (?, ?, ?, ?, ?, ?, ?, ?)')
        const updateDiscovery = patch && db.prepare(`update file set size = @size, language = @language,
          disposition = iif(@capture, disposition, @status), disposition_detail = iif(@capture, disposition_detail, @detail),
          capabilities = iif(@capture, capabilities, @capabilities)
          where id = @id and (size is not @size or language is not @language or
            (not @capture and (disposition is not @status or disposition_detail is not @detail or capabilities is not @capabilities)))`)
        const added = new Set(patch?.added)
        db.transaction(() => {
          for (const d of discovered) {
            const id = fileId(d.path)
            if (updateDiscovery && !added.has(d.path)) updateDiscovery.run({ id, size: d.size, language: d.language, capture: Number(d.status === 'capture'), status: DISPOSITION[d.status], detail: d.detail, capabilities: unreadCaps(d) })
            else insertFile.run(id, d.path, null, d.size, d.language, DISPOSITION[d.status], d.detail, unreadCaps(d))
          }
          // A patch that adds or removes files (#740) puts the file rows in the order a clean index writes them; the rows that cite a removed file go with the files it re-analyses.
          if (patch && (patch.added.length || patch.removed.length)) {
            db.prepare('delete from file where id in (select value from json_each(?))').run(JSON.stringify(patch.removed.map(fileId)))
            db.exec('create temp table patch_file_order (id text primary key, n integer not null) without rowid')
            const put = db.prepare('insert into patch_file_order values (?, ?)')
            discovered.forEach((d, i) => put.run(fileId(d.path), i + 1))
            // Negated first, so no row moves onto one that has yet to move.
            db.exec('update file set rowid = -o.n from patch_file_order o where o.id = file.id and file.rowid <> o.n; update file set rowid = -rowid where rowid < 0; drop table patch_file_order')
          }
        })()
      }

      const fileResults = new Map<string, { status: string; detail?: string; capabilities: Record<string, string> }>()
      const writer = new FactWriter(db, store, repo.id, fileId, hashOf, configPaths, !!patch)
      // A whole build hashes each batch's declarations and indexes its files' terms while it waits for the next (#624); what is left, the stages do.
      const idle = idleWork(db, adapterLastRead)
      const ready = patch ? undefined : await readyTerms
      const hashBodies = bodyHasher(db, store, true), writeTerms = fileTermWriter(db, store, ready)
      const early = (response: Pick<AnalyzeResponse, 'symbols' | 'file_results'>) => {
        for (const p of new Set(response.symbols.map((s) => s.path))) { const h = hashOf.get(p); if (h) idle.add(() => void hashBodies({ id: fileId(p), content_hash: h })) }
        for (const f of response.file_results) { const h = hashOf.get(f.path); if (h && f.status === 'ok') idle.add(() => writeTerms({ id: fileId(f.path), path: f.path, content_hash: h })) }
      }
      let pending: Array<{ rel: Rel; producer: Producer }> = []
      // The adapters that failed a file: their other facts can name a symbol of it that was never delivered.
      const lossy = new Set<string>()
      // Every symbol the adapters declared, for the pass that binds names (FR171).
      const declared: Sym[] = []
      // The endpoints, with their ranges, for the pass that links HTTP clients to handlers (FR255).
      const endpoints: EndpointSym[] = []
      const note = (symbols: AnalyzeResponse['symbols'], p: Producer) => { for (const s of symbols) { declared.push({ producer: p.id, local_id: s.local_id, path: s.path, kind: s.kind, name: s.name, qualified_name: s.qualified_name, start: s.range.start_byte, end: s.range.end_byte }); if (s.kind === 'endpoint') endpoints.push({ producer: p.id, local_id: s.local_id, path: s.path, name: s.name, qualified_name: s.qualified_name, range: s.range, signature: s.signature }) } }
      const done = new Set((db.prepare('select adapter, batch from resume_batch').all() as Array<{ adapter: string; batch: number }>).map((r) => `${r.adapter}#${r.batch}`))
      const markDone = db.prepare('insert into resume_batch (adapter, batch) values (?, ?)')
      const batches = { done: 0, total: 0 }
      const partial = new Map<string, { paths: string[]; reason: string }>()
      // The digest of each adapter's workspace facts, and a patch's re-analysed files' facts, written once analysis is done.
      const workspaceDigests: Record<string, string> = {}
      // The same without the relationships; and the adapters whose workspace relationships an added or removed file changed, written again whole (#740).
      const workspaceShapes: Record<string, string> = {}
      // And without the `contains` relationships, which are all an added or removed file changes of the patching adapter's own workspace (#860).
      const workspaceUncontained: Record<string, string> = {}
      const rewritten = new Set<string>()
      // The same without the ORM sites, which a patch compares file by file (#955).
      const workspaceCore: Record<string, string> = {}
      const workspaceSites: Record<string, Record<string, string>> = {}
      const patched: { symbols: AnalyzeResponse['symbols']; results: AnalyzeResponse['file_results']; producer?: Producer } = { symbols: [], results: [] }
      // Files a fallback adapter could not analyse are read by the syntax tier in a run of its own, after every other adapter, so one process sees them all (FR311, FR313).
      const byPath = new Map(captured.map((c, i) => [c.path, { c, i }]))
      let late: AdapterRun | undefined
      // The files a patch saw fall back again: each must, or the copy's syntax-tier rows are not what a clean index writes.
      const fellAgain = new Set<string>()
      const fellFacts: Array<{ adapter: string; path: string; input: string; alone?: string; content: string }> = []
      const handOff = (run: AdapterRun, file: string, detail: string | undefined, reason: string, lost: boolean) => {
        if (patch && !patch.fellBack.has(file)) throw new NotPatchable(`adapter ${run.spec.id} failed ${file}`)
        fellAgain.add(file)
        // A fallback the adapter's death or budget caused is not a function of the inputs; any other is, while its key is the same. A file in no project fails alone by its own key: no other file's edit changes that.
        if (!lost) fellFacts.push({ adapter: run.spec.id, path: file, input: run.keys!.get(file)!, ...(detail === 'not_in_any_project' ? { alone: run.alone!(file) } : {}), content: hashOf.get(file)! })
        const entry = byPath.get(file)!
        entry.c.adapter = 'syntax'
        entry.c.detail = `adapter_failed:${run.spec.id}${detail ? `:${detail}` : ''}`
        if (!late) runs.push(late = { spec: { ...syntaxSpec!, id: 'syntax-fallback' }, sources: [], configs: [], mode: 'no_execution' })
        late.sources.push(entry.c)
        const seen = handoffs.get(run.spec.id)
        handoffs.set(run.spec.id, { files: (seen?.files ?? 0) + 1, reason: seen?.reason ?? reason, kind: 'failed' })
      }
      /** A failed file of a fallback adapter has no facts of its own: the syntax tier reads it instead. */
      const demote = (run: AdapterRun, r: AnalyzeResponse): AnalyzeResponse => {
        if (r.file_results.some((f) => f.status === 'failed')) lossy.add(run.manifest!.id)
        const failed = new Set(canFallBack(run.spec) ? r.file_results.filter((f) => f.status === 'failed').map((f) => f.path) : [])
        if (!failed.size) return r
        for (const f of r.file_results) if (failed.has(f.path)) handOff(run, f.path, f.detail === DIED ? undefined : f.detail, f.detail === DIED ? r.diagnostics[0]?.message ?? 'died' : f.detail ?? 'failed', f.detail === DIED || f.detail === 'memory_budget')
        return { symbols: r.symbols.filter((x) => !failed.has(x.path)), relationships: r.relationships.filter((x) => !failed.has(x.site.path)), file_results: r.file_results.filter((f) => !failed.has(f.path)), diagnostics: r.diagnostics }
      }
      const batchSize = BATCH()
      // What was not read ahead by now is read as each batch asks for it.
      cache.stopPreload()
      for (const run of runs) {
        if (run === late) {
          late.sources.sort((a, b) => byPath.get(a.path)!.i - byPath.get(b.path)!.i)
          // The syntax tier that starts here is held to a budget like every adapter, and shown with the others.
          const { adapter_memory_mb: lateSetting, ...lateConfig } = catalog.adapterConfig(repo.id, 'syntax')
          const lateBudget = adapterBudget({ adapter_memory_mb: lateSetting })
          late.budgetMb = lateBudget.mb; late.budgetSource = lateBudget.source
          adapterBudgets[late.spec.id] = { mb: lateBudget.mb, source: lateBudget.source }
          const proc = late.process = new AdapterProcess(syntaxSpec!.entry()!, undefined, testMs('PROOFMESH_TEST_ADAPTER_RSS_SAMPLE_MS', 50, 2000), late.spec.id, undefined, lateBudget.mb)
          progress({ phase: 'initialize', adapter: late.spec.id, done: 0, total: late.sources.length })
          const init = await proc.initialize({
            protocol_version: PROTOCOL_VERSION, workspace, repository_root: repo.root, analysis_mode: requestedMode,
            files: late.sources.map((c) => ({ path: c.path, content_hash: hashOf.get(c.path)!, language: c.language! })),
            config: lateConfig,
          }).catch((e) => {
            // Over budget while loading: its files fail with memory_budget, as for any adapter, and the index goes on.
            if (e instanceof AdapterBudgetError) { late!.unstartable = e; memoryRestarts.push({ adapter: late!.spec.id, ...peakOf(e), files: late!.sources.length, action: 'adapter_failed' }); return undefined }
            throw e instanceof AdapterProtocolError ? adapterFailure(late!.spec.id, finished, 'failed to initialize', e) : e
          })
          late.manifest = init?.adapter ?? { id: late.spec.id, version: 'not_started', protocol_version: PROTOCOL_VERSION, languages: [...late.spec.languages], toolchain: {} }; late.inputs = []; late.units = init?.units
          late.entrySha256 = init ? sha256File(syntaxSpec!.entry()!) : 'not_started'
          prepareKeys(late, lateConfig)
        }
        for (const c of run.configs) if (c.role === 'config') fileResults.set(c.path, { status: 'ok', capabilities: { text: 'complete' } })
        const producer: Producer = { id: run.manifest!.id, version: run.manifest!.version, mode: run.mode }
        // Workspace facts span files, so they are asked for on every index and never cached; checkpointed as batch -1.
        // The plan says up front how many files this adapter re-analyses and how many replay cached facts.
        const reusable = run.sources.filter((s) => cache!.has(run.keys!.get(s.path)!)).length
        // Helpers are worth their memory only when many files are analysed whole; a patch or a mostly cached index sends them away.
        if (!run.unstartable && !run.initFailure && !patch && analysisWorkers(run.spec.id, run.sources.length - reusable) > 1) startHelpers(run, run.sources.length - reusable)
        else stopHelpers(run)
        progress({ phase: 'analyze', adapter: run.spec.id, language: languagesOf(run), done: 0, total: run.sources.length, plan: { mode: reusable ? 'incremental' : 'full', analyse: run.sources.length - reusable, reuse: reusable, budget_mb: run.budgetMb!, budget_source: run.budgetSource! } })
        const wsJournal = path.join(stagingDir(dataDir, snapshotId), `batch-${run.spec.id}-workspace.json`)
        let ws: AnalyzeResponse, wsFailed = false
        if (done.has(`${run.spec.id}#-1`)) {
          ws = JSON.parse(fs.readFileSync(wsJournal, 'utf8')) as AnalyzeResponse
          writer.remember(ws, producer)
        } else {
          try {
            ws = run.unstartable || run.initFailure ? { symbols: [], relationships: [], file_results: [], diagnostics: [] } : expandRawDdl(await run.process!.workspace())
          } catch (e) {
            if (!(e instanceof AdapterProtocolError)) throw e
            if (!(e instanceof AdapterBudgetError)) {
              // Precise file facts are never published without their workspace facts: a fallback adapter that cannot answer gives all its files to the syntax tier.
              if (!canFallBack(run.spec) && !lock.allowPartial) throw adapterFailure(run.spec.id, finished, 'failed to answer workspace', e)
              run.initFailure = e
              ws = { symbols: [], relationships: [], file_results: [], diagnostics: [] }
              wsFailed = true
            } else {
            // Facts that span files are not retried in pieces; the adapter's files fail with the budget as the reason.
            run.unstartable = e
            memoryRestarts.push({ adapter: run.spec.id, ...peakOf(e), files: run.sources.length, action: 'adapter_failed' })
            ws = { symbols: [], relationships: [], file_results: [], diagnostics: [] }
            }
          }
          const facts = placeless(ws)
          workspaceDigests[run.spec.id] = sha256(canonicalJson(facts))
          workspaceShapes[run.spec.id] = sha256(canonicalJson({ symbols: facts.symbols, file_results: facts.file_results }))
          workspaceUncontained[run.spec.id] = sha256(canonicalJson({ ...facts, relationships: facts.relationships.filter((r) => r.type !== 'contains') }))
          const orm = ormSplit(ws)
          workspaceCore[run.spec.id] = orm.core
          if (Object.keys(orm.sites).length) workspaceSites[run.spec.id] = orm.sites
          // A patch keeps the workspace facts the copy holds, so they must be the ones it was sealed with, but for their places in the
          // re-analysed files: the patching adapter's symbols there are rewritten with the files' own, and every relationship sited there is (#829).
          if (patch) {
            const mine = ws.symbols.filter((x) => patch!.files.has(x.path))
            if (wsFailed || run.unstartable || (mine.length && (patch.go || run.spec.id !== patch.adapter)) || ws.file_results.some((f) => patch!.files.has(f.path))) throw new NotPatchable(`the workspace facts of ${run.spec.id} changed`)
            // A project names each file it contains, so an added or removed file changes the relationships of another adapter's workspace, never its symbols.
            // A body edit that adds, drops or changes an ORM site in a re-analysed file changes nothing else of the workspace (#955).
            const was = patch.side.sites?.[run.spec.id] ?? {}, now = workspaceSites[run.spec.id] ?? {}
            const sitesMoved = run.spec.id === patch.adapter && !patch.added.length && !patch.removed.length && patch.side.core?.[run.spec.id] === orm.core
              && [...new Set([...Object.keys(was), ...Object.keys(now)])].every((f) => patch!.files.has(f) || was[f] === now[f])
            if (patch.side.workspace[run.spec.id] !== workspaceDigests[run.spec.id] && !sitesMoved) {
              if (!patch.added.length && !patch.removed.length) throw new NotPatchable(`the workspace facts of ${run.spec.id} changed`)
              // The patching adapter's projects (C#) contain the added file's module, which is written with it, and no longer the removed file's, which goes with it: the rest must be as sealed.
              if (run.spec.id === patch.adapter) { if (patch.side.uncontained?.[run.spec.id] !== workspaceUncontained[run.spec.id]) throw new NotPatchable(`the workspace facts of ${run.spec.id} changed`) }
              else if (patch.side.shapes?.[run.spec.id] !== workspaceShapes[run.spec.id]) throw new NotPatchable(`the workspace facts of ${run.spec.id} changed`)
              else rewritten.add(run.spec.id)
            }
            writer.mapSymbols(ws.symbols.filter((x) => !patch!.files.has(x.path)), producer)
            // A clean index writes the workspace symbols before the files' own, so they lead the re-analysed files' symbols.
            patched.symbols.push(...mine)
          // A workspace that failed is not journalled: a resumed run asks again, and replays only the handoffs its batches journalled.
          } else if (!wsFailed) {
            fs.writeFileSync(wsJournal, JSON.stringify(ws))
            db.transaction(() => { writer.symbols(ws.symbols, producer); writer.positionFacts(ws.file_results, producer); markDone.run(run.spec.id, -1) })()
            early(ws)
          }
        }
        note(ws.symbols, producer)
        for (const r of ws.relationships) pending.push({ rel: r, producer })
        for (const fr of ws.file_results) fileResults.set(fr.path, { status: fr.status, ...(fr.detail ? { detail: fr.detail } : {}), capabilities: fr.capabilities as Record<string, string> })
        /** Replays the cached facts of files whose key is unchanged and analyses only the rest, assembled in file order. */
        const failedByBudget = (paths: string[]): Map<string, FileFacts> => new Map(paths.map((p) => [p, { symbols: [], relationships: [], file_result: { path: p, status: 'failed', detail: 'memory_budget', capabilities: {} } } as FileFacts]))
        const overran = (e: AdapterBudgetError, files: number, action: 'smaller_batches' | 'file_failed' | 'adapter_failed') => {
          memoryRestarts.push({ adapter: run.spec.id, ...peakOf(e), files, action })
          log('warning', 'adapter passed its memory budget', { adapter: run.spec.id, budget_mb: e.budgetMb, files, action })
        }
        /** The chunks in order: this adapter process takes them one at a time, and each helper that has loaded takes what is left; a helper that fails gives its chunk back. */
        const inChunks = async (chunks: string[][]): Promise<Array<Map<string, FileFacts>>> => {
          const out: Array<Map<string, FileFacts>> = new Array(chunks.length)
          const queue = chunks.map((_, i) => i)
          const mine = async () => { while (queue.length) { const i = queue.shift()!; out[i] = await withinBudget(chunks[i]!) } }
          const loops: Array<Promise<void>> = []
          const theirs = async (h: NonNullable<AdapterRun['helpers']>[number]) => {
            while (queue.length && !h.dead && !run.unstartable) {
              const i = queue.shift()!
              try { out[i] = splitByFile(await h.proc.analyze(chunks[i]!), chunks[i]!) } catch (e) { h.dead = true; queue.unshift(i); log('debug', 'analysis helper gave its chunk back', { adapter: run.spec.id, files: chunks[i]!.length, reason: e instanceof Error ? e.message.slice(0, 200) : String(e) }) }
            }
          }
          for (const h of run.helpers ?? []) if (!h.dead) void h.ready.then((ok) => { if (!ok) h.dead = true; else if (queue.length) loops.push(theirs(h)) })
          await mine()
          for (;;) {
            await Promise.all(loops)
            if (!queue.length) break
            await mine()
          }
          return out
        }
        /**
         * Analyses files within the adapter's budget. An adapter that passes it is started again with half the files, and with batches
         * of that size from then on; a file that alone passes it fails with `memory_budget` and the others go on.
         */
        const withinBudget = async (paths: string[]): Promise<Map<string, FileFacts>> => {
          if (run.unstartable) return failedByBudget(paths)
          const cap = run.cap ?? Math.min(paths.length, ANALYZE_CHUNK(run.spec))
          if (paths.length > cap) {
            const chunks: string[][] = []
            for (let at = 0; at < paths.length; at += cap) chunks.push(paths.slice(at, at + cap))
            return new Map((await inChunks(chunks)).flatMap((m) => [...m]))
          }
          try {
            const answered = splitByFile(await run.process!.analyze(paths), paths)
            run.streak = 0
            return answered
          } catch (e) {
            if (!(e instanceof AdapterBudgetError)) throw e
            overran(e, paths.length, paths.length === 1 ? 'file_failed' : 'smaller_batches')
            try {
              await run.process!.restart()
            } catch (again) {
              if (!(again instanceof AdapterBudgetError)) throw again
              run.unstartable = again
              overran(again, paths.length, 'adapter_failed')
              return failedByBudget(paths)
            }
            // A budget below what the adapter needs for any file would restart it once per file: after a run of such files it is given up on.
            if (paths.length === 1 && (run.streak = (run.streak ?? 0) + 1) >= MAX_FILE_OVERRUNS) { run.unstartable = e; overran(e, 1, 'adapter_failed') }
            if (paths.length === 1) return failedByBudget(paths)
            run.cap = Math.max(1, Math.floor(paths.length / 2))
            return withinBudget(paths)
          }
        }
        /**
         * Asks the adapter for the files of a batch it has no cached facts for, and answers with what finishes the batch: caching what was
         * analysed and assembling the answer in file order. The two are apart so the host can finish one batch (a cache write and the rows
         * of its symbols) while the adapter already analyses the next (#624).
         */
        const analyse = async (batch: string[]): Promise<() => Promise<AnalyzeResponse>> => {
          // Once an adapter cannot run within its budget, none of its files are answered from the cache: the snapshot says what this budget could do.
          if (run.unstartable) return async () => assemble(batch.map((p) => failedByBudget([p]).get(p)!))
          // An adapter that could not start or answer workspace has no facts to give, cached or not.
          if (run.initFailure) throw run.initFailure
          const keys = run.keys!
          const cached = new Map(batch.flatMap((p) => { const hit = cache!.get(keys.get(p)!); return hit ? [[p, hit] as const] : [] }))
          const missing = batch.filter((p) => !cached.has(p))
          if (run.dead && missing.length) throw run.dead
          const fresh = missing.length ? await withinBudget(missing) : new Map<string, FileFacts>()
          return async () => {
            // A file the budget failed is not cached: under a larger budget it would be analysed.
            await cache!.put(repo.id, run.spec.id, missing.filter((p) => fresh.get(p)!.file_result?.detail !== 'memory_budget' && !(run.spec.fallback && fresh.get(p)!.file_result?.status === 'failed')).map((p) => [keys.get(p)!, fresh.get(p)!]))
            reuse.reused += cached.size
            reuse.analysed += missing.length
            // A file whose content and facts are those the copy holds keeps its rows, as a replayed file does: only facts that changed are written.
            if (patch && run.spec.id === patch.adapter) for (const p of missing) if (patch.same.get(p) === sha256(JSON.stringify(fresh.get(p)))) patch.files.delete(p)
            return assemble(batch.map((p) => cached.get(p) ?? fresh.get(p)!))
          }
        }
        // The next batch's request, already sent while this one is finished; its failure waits to be raised where that batch is read.
        let ahead: Promise<() => Promise<AnalyzeResponse>> | undefined
        for (let i = 0; i < run.sources.length; i += batchSize) {
          const batch = run.sources.slice(i, i + batchSize).map((s) => s.path)
          const number = i / batchSize, journal = path.join(stagingDir(dataDir, snapshotId), `batch-${run.spec.id}-${number}.json`)
          batches.total++
          progress({ phase: 'analyze', adapter: run.spec.id, language: languagesOf(run), done: i, total: run.sources.length })
          let response: AnalyzeResponse
          if (done.has(`${run.spec.id}#${number}`)) {
            const raw = JSON.parse(fs.readFileSync(journal, 'utf8')) as AnalyzeResponse
            // GC can remove unpublished objects between a checkpoint and its resumption.
            const missing = batch.filter(p => !cache!.has(run.keys!.get(p)!))
            if (missing.length) {
              const facts = splitByFile(raw, batch)
              await cache!.put(repo.id, run.spec.id, missing.flatMap(p => {
                const fact = facts.get(p)!
                if (fact.file_result?.detail === DIED || fact.file_result?.detail === 'memory_budget' || (run.spec.fallback && fact.file_result?.status === 'failed')) return []
                return [[run.keys!.get(p)!, fact]]
              }))
            }
            response = demote(run, raw)
            writer.remember(response, producer)
            batches.done++
          } else {
            let raw: AnalyzeResponse
            try {
              const asked = ahead
              ahead = undefined
              const finish = await idle.during(asked ?? analyse(batch))
              const next = run.sources.slice(i + batchSize, i + 2 * batchSize).map((s) => s.path)
              if (next.length && !done.has(`${run.spec.id}#${number + 1}`)) { ahead = analyse(next); ahead.catch(() => {}) }
              raw = await finish()
            } catch (e) {
              if (!(e instanceof AdapterProtocolError)) throw e
              if (patch) throw new NotPatchable(`adapter ${run.spec.id} failed on a batch`)
              if (!canFallBack(run.spec) && !lock.allowPartial) throw adapterFailure(run.spec.id, finished, 'failed on a batch', e, { paths: batch.length })
              run.dead = e
              // The adapter is gone: the files it had cached facts for keep them, and the rest are failed, which hands them to the syntax tier. The journal records the handoff, so a resumed run makes it again.
              raw = { ...assemble(batch.map((p) => (run.initFailure ? undefined : cache!.get(run.keys!.get(p)!)) ?? died(p))), diagnostics: [{ level: 'error', message: adapterFailure(run.spec.id, finished, 'failed on a batch', e).details.stored_message as string }] }
            }
            response = demote(run, raw)
            if (patch) {
              // Only the re-analysed files are written, once every file is analysed; the copy holds every other file's rows.
              const mine = (p: string) => patch!.files.has(p)
              writer.mapSymbols(response.symbols.filter((x) => !mine(x.path)), producer)
              patched.symbols.push(...response.symbols.filter((x) => mine(x.path)))
              patched.results.push(...response.file_results.filter((f) => mine(f.path)))
              if (run.spec.id === patch.adapter) patched.producer = producer
            } else {
              writeJournal(journal, raw)
              await writeBatch(db, writer, response, producer, () => markDone.run(run.spec.id, number))
              early(response)
              faultPoint('after_batch')
            }
          }
          note(response.symbols, producer)
          for (const r of response.relationships) pending.push({ rel: r, producer })
          for (const fr of response.file_results) fileResults.set(fr.path, { status: fr.status, ...(fr.detail ? { detail: fr.detail } : {}), capabilities: fr.capabilities as Record<string, string> })
          // A file of an adapter with no syntax tier under it that died on it: kept in the snapshot as failed, and named as missing (FR342).
          const lost = response.file_results.filter((f) => f.status === 'failed' && f.detail === DIED).map((f) => f.path)
          if (lost.length) { const seen = partial.get(run.spec.id); partial.set(run.spec.id, { paths: [...(seen?.paths ?? []), ...lost], reason: seen?.reason ?? response.diagnostics[0]?.message ?? 'died' }) }
        }
        if (!partial.has(run.spec.id)) finished.push(run.spec.id)
        // An adapter that has answered every batch holds its program and checker for nothing: it leaves now, not when the index ends (#32).
        // Its last memory sample (a `ps` of every process, tens of milliseconds) is taken on the way out, not waited for here (#625).
        if (run.process) { const proc = run.process; run.closing = Promise.all([proc, ...(run.helpers ?? []).map((h) => h.proc)].map((p) => p.sampleRss())).then(() => { stopHelpers(run); return proc.shutdown() }) }
      }
      analysed = true
      idle.stop()
      // Every fact object is written now, and most are already durable: each batch's were synced while analysis went on, since the stages below hold the main thread (#624).
      const factsDurable = cache.flush()
      factsDurable.catch(() => {})
      // The host's own work after the last adapter's analyze has stages of its own, so it is not charged to that adapter (#625).
      progress({ phase: 'analyze', stage: 'tree check', done: 0, total: 0 })
      // A file edited after capture would make the snapshot a mix of two trees, so it is not published (FR013).
      const untouched = (p: string) => unchangedSince(path.join(root, p), statted.get(p), captureStart)
      const moved = [...unstable(root, [...captured, ...docs], untouched), ...envFiles.filter((e) => { if (untouched(e.path)) return false; try { return envFile(e.path, fs.readFileSync(path.join(root, e.path)))?.hash !== e.hash } catch { return true } }).map((e) => e.path)]
      if (moved.length) throw new ProofmeshError('UNSTABLE_WORKTREE', `${moved.length} file${moved.length === 1 ? '' : 's'} changed while indexing (${moved.slice(0, 3).join(', ')}); index again when the tree is quiet`, { detail: 'changed_during_capture', paths: moved.slice(0, 20) })
      const writeProgress = (stage: string) => (done = 0, total = 0) => progress({ phase: 'write', stage, done, total })
      if (!patch) progress({ phase: 'write', done: 0, total: pending.length })
      // The names the language's rules can bind are bound before anything is written, from the whole workspace's facts (FR171).
      const generatedPaths = new Set(captured.filter((c) => c.generated).map((c) => c.path))
      const readCaptured = (p: string) => { const h = hashOf.get(p); return h ? store.read(h) : undefined }
      // A file found unchanged after its workspace symbols were taken (#868) keeps its rows, those symbols' included: they are the copy's, as the workspace digest is.
      if (patch && patched.producer) {
        writer.mapSymbols(patched.symbols.filter((s) => !patch!.files.has(s.path)), patched.producer)
        patched.symbols = patched.symbols.filter((s) => patch!.files.has(s.path))
      }
      // A patch registers the re-analysed files' symbols only when it rewrites them, below: they are delivered, not lost (#841 with #843).
      if (lossy.size) pending = writer.withoutLost(pending, lossy, new Set(patched.producer ? patched.symbols.map((s) => `${patched.producer!.id}:${s.local_id}`) : []))
      if (patch) progress({ phase: 'analyze', stage: 'bindings and seams', done: 0, total: 0 })
      const bound = vendoredGoImports(constrain(declared, pending, readCaptured, (p) => generatedPaths.has(p)), discovered, (p) => fs.readFileSync(path.join(root, p), 'utf8'))
      // A call across a foreign-function interface is bound to the other side by its mechanism's naming rule (FR460); the other seam passes read the rows as the adapters wrote them.
      const ffi = linkFfi(declared, bound, readCaptured, { id: FFI_PRODUCER, version: FFI_SEAMS_VERSION, mode: analysisMode })
      // Millions of relationships take minutes to write: progress inside the transaction keeps the job and the index lease alive.
      // Each HTTP client is then linked to the handler of the endpoint it names, whatever language either is in (FR255), and each gRPC or
      // GraphQL contract to the code that implements and calls it (FR403, FR404).
      const linked = [...ffi, ...linkHttp(declared, endpoints.filter((e) => !isContract(e.qualified_name)), bound, { id: 'seams-http', version: SEAMS_VERSION, mode: analysisMode }), ...linkSchemas(declared, endpoints, bound, { id: 'seams-schema', version: SCHEMA_SEAMS_VERSION, mode: analysisMode })]
      // A patch rewrites the re-analysed files' symbols and positions, every relationship that names them or is sited in them, and the
      // passes that span files whole (seams, mentions); every other row of the copy is what a clean index writes. `staleIds` holds the
      // assertions of the copy that may no longer hold: those of the rewritten passes and those naming the files or citing evidence in them.
      const pFileIds = patch ? [...patch.files].map(fileId) : []
      const patchedFiles = patch ? new Set(pFileIds) : undefined
      const ownershipFiles = captured.filter((c) => c.role === 'ownership' && !notUtf8.has(c.path))
      const ownersFile = effectiveCodeowners(ownershipFiles.map((c) => c.path))
      // The files' status, then the metrics process on the final spans. A whole build starts it before its relationships are written, so it
      // counts beside them too (#624); a patch rewrites symbols with its relationships, so it starts after them.
      const statusAndMetrics = () => {
        writeProgress('file status')()
        for (const c of ownershipFiles) fileResults.set(c.path, { status: 'ok', capabilities: { text: 'complete', syntax: 'complete', symbols: 'complete', imports: 'unsupported', references: 'unsupported', resolved_calls: 'unsupported', framework: 'unsupported' } })
        for (const c of captured) if (c.role === 'registry') fileResults.set(c.path, { status: 'ok', capabilities: { text: 'complete' } })
        for (const p of notUtf8) fileResults.set(p, { status: 'failed', detail: 'not_utf8', capabilities: {} })

        const updateFile = db.prepare(`update file set disposition = @status, disposition_detail = @detail, content_hash = @hash, capabilities = @caps
          where path = @path and (disposition is not @status or disposition_detail is not @detail or content_hash is not @hash or capabilities is not @caps)`)
        // The tier that produced a source file's facts rides beside its capabilities (FR137); capture-only files have none.
        const tierOf = (c: Captured): { tier: string } | {} => {
          if (c.role !== 'source') return {}
          if (c.adapter === 'scip') return { tier: `scip:${c.scip}` }
          // A deploy file is read by pattern, never by its toolchain: the syntax tier, whichever adapter reads it (FR2246).
          if (c.adapter === 'syntax' || c.language === 'deploy') return { tier: 'syntax' }
          const id = owner(c.language!)?.id
          return id ? { tier: id === 'syntax' ? 'syntax' : `precise:${id}` } : {}
        }
        // A generated file is indexed like any other and says it is generated (FR292).
        const flagOf = (c: Captured): { generated: string } | {} => (c.generated ? { generated: 'true' } : {})
        db.transaction(() => {
          for (const c of captured) {
            const fr = fileResults.get(c.path)
            if (!fr) updateFile.run({ status: 'failed', detail: 'not_analysed', hash: null, caps: capabilities({}, 'failed'), path: c.path })
            // Discovery's detail stays: a file a stale SCIP index covers is indexed by its usual adapter and says why (A27).
            else if (fr.status === 'ok') updateFile.run({ status: 'indexed', detail: c.detail ?? fr.detail ?? null, hash: c.hash, caps: capabilities({ ...fr.capabilities, ...tierOf(c), ...flagOf(c) }, 'unsupported'), path: c.path })
            else updateFile.run({ status: 'failed', detail: fr.detail ?? 'adapter_failure', hash: null, caps: capabilities({ ...fr.capabilities, ...flagOf(c) }, 'failed'), path: c.path })
          }
        })()
        // Metrics of files unchanged since the current snapshot are taken from it; one that cannot be opened has none to give.
        // A patch measures only the re-analysed files, and takes counts it can reuse from the snapshot it copied, which is whole.
        // The spans are final once every file has its status: the metrics process counts them while the stages after it write (#624).
        const last = patch?.base ?? catalog.currentSnapshot(repo.id)
        let prior: Database.Database | undefined
        try { prior = last ? openSnapshot(catalog, last) : undefined } catch { /* every file is measured */ }
        try { measuring = startMetrics(db, store, prior, undefined, patchedFiles) } finally { prior?.close() }
      }
      const evidenceFiles = [...pFileIds]
      let relationships: Record<string, string> | undefined
      let staleIds: string[] = []
      let envWas = new Set<string>()
      let envKept = false
      let reownAfter: ((check: boolean) => string[]) | undefined
      // Evidence a patch gave to another path: the sites of the assertions citing it are filled again.
      const movedEvidence: string[] = []
      if (patch) {
        if (memoryRestarts.length || partial.size || fellAgain.size !== patch.fellBack.size || runs.some((r) => r.dead || r.unstartable || r.initFailure) || patched.results.length !== patch.files.size - patch.removed.length || patched.results.some((f) => f.status !== 'ok')) throw new NotPatchable('an adapter did not analyse every file')
        const producer = patched.producer!, files = patch.files
        log('debug', 'patch writes the files whose facts changed', { files: files.size })
        progress({ phase: 'analyze', stage: 'patched symbols', done: 0, total: 0 })
        const list = (xs: Iterable<string>) => JSON.stringify([...xs])
        // The environment-variable rows are written again whole after everything else, as a clean index writes them (#797): the files that had any are scanned again with the re-analysed ones.
        // A path with the bytes of one that had any reads what it reads, though its evidence is filed under the other (#842): their content hashes are in the set too.
        envWas = new Set((db.prepare("select distinct f.path, f.content_hash from evidence e join file f on f.id = e.file_id where e.extractor = 'env-vars'").raw().all() as Array<[string, string | null]>).flat().filter((x): x is string => !!x))
        // Paths with the same bytes share their evidence: the rows of a rewritten path that another path still cites go to that path before the patch writes (#842).
        const wasHash = new Map(db.prepare('select path, content_hash from file where content_hash is not null').raw().all() as Array<[string, string]>)
        // A by-site patch whose files neither read nor read an environment variable leaves those rows as the copy holds them (#625): every other
        // file and its symbols are unchanged, and a by-site file is never a wrapper or a wrapper's caller (both are precise-tier). An added or removed file
        // could take rowids after them, so it writes them again.
        // Outside Go the same holds while the definer files are as they were (#1293). A re-analysed file that now holds a hosting resource or
        // calls a wrapper is caught once its rows are written (`envStale`), and the rows are then written again.
        const envMeta = patch.meta.get('env_vars'), definersWere = envMeta === undefined ? {} : (JSON.parse(envMeta) as { files?: Record<string, string> }).files ?? {}
        envKept = !patch.added.length && !patch.removed.length && (patch.go || canonicalJson(definersWere) === canonicalJson(Object.fromEntries(envFiles.map((e) => [e.path, e.hash])))) && [...files].every((f) => {
          const c = capturedAt.get(f), bytes = c && store.read(c.hash)
          return !envWas.has(f) && ![wasHash.get(f), hashOf.get(f)].some((h) => h && envWas.has(h)) && !!c && !!bytes && !(c.language && READ_LANGUAGES.has(c.language) && reads(f, c.language, bytes.toString('utf8')).length)
        })
        const groups = (hashes: Map<string, string>) => { const m = new Map<string, string[]>(); for (const [p, h] of hashes) m.set(h, [...(m.get(h) ?? []), p]); return m }
        const [byOld, byNew] = [groups(wasHash), groups(hashOf)]
        const touchedHashes = new Set([...files].flatMap((f) => [wasHash.get(f), hashOf.get(f)]).filter((h): h is string => h !== undefined))
        const reowning = (groupOf: Map<string, string[]>, keep: (p: string) => boolean, check: boolean): string[] => reownShared(db, {
          members: new Map([...touchedHashes].map((h) => [h, (groupOf.get(h) ?? []).filter(keep)])), scan: [...new Set([...touchedHashes].flatMap((h) => [...(byOld.get(h) ?? []), ...(byNew.get(h) ?? [])]))],
          order: new Map(runs.find((r) => r.spec.id === producer.id)!.sources.map((x, i) => [x.path, i])), producer: producer.id, fileId, hashOf: (p) => hashOf.get(p), check })
        db.transaction(() => {
          if (!envKept) writer.clearEnvVars()
          // The sources of the patching adapter in the order a clean index writes them, which places an added file's rows.
          const order = runs.find((r) => r.spec.id === producer.id)!.sources.map((x) => x.path)
          if (touchedHashes.size && !patch!.go) { movedEvidence.push(...reowning(byOld, (p) => !files.has(p), false)); reownAfter = (check) => reowning(byNew, () => true, check) }
          if (patch!.go) writer.replaceGoSymbols(patched.symbols, producer, pFileIds, order)
          const old = patch!.go ? [] : writer.patchSymbols(patched.symbols, producer, pFileIds, order)
          const pSymbols = patch!.go ? new Set<string>() : new Set(writer.idsOf(patched.symbols))
          if (hasBySite) relationships = writer.relationshipDigests(linked)
          const sites = patch!.go ? changedGoSites(patch!.side.relationships!, relationships!, rewritten) : new Set<string>()
          if (patch!.go && [...files, ...sites].some((file) => patch!.shared.has(file))) throw new NotPatchable('a rewritten file shares its evidence with another path')
          for (const site of sites) if (!files.has(site)) evidenceFiles.push(fileId(site))
          const passes = list([...SEAMS, ...MENTIONS, ...rewritten])
          // json_each first, so each pass is looked up by assertion_by_adapter rather than every assertion read (#625).
          const stalePasses = 'select a.id from json_each(@passes) p cross join assertion a on a.adapter = p.value'
          const named = `select id from assertion where source_id in (select value from json_each(@named)) and adapter not in ('codeowners', 'env-vars')
            union select id from assertion where target_id in (select value from json_each(@named)) and adapter not in ('codeowners', 'env-vars')
            union select assertion_id from assertion_candidate where symbol_id in (select value from json_each(@old))
            union select assertion_id from assertion_evidence where evidence_id in (select id from evidence where file_id in (select value from json_each(@files)))`
          // An assertion's site is its first evidence's file, so the sited ones are found from that file's evidence, not by reading every syntax assertion (#625).
          const goSites = new Set([...sites, ...files])
          if (patch!.go) staleIds = db.prepare(`${stalePasses}
            union select a.id from json_each(@siteFiles) j cross join evidence e on e.file_id = j.value cross join assertion_evidence ae on ae.evidence_id = e.id
              cross join assertion a on a.id = ae.assertion_id where a.adapter = 'syntax' and a.site_path in (select value from json_each(@sites))`)
            .pluck().all({ passes, sites: list(goSites), siteFiles: list([...goSites].map(fileId)) }) as string[]
          // As for the other patches (#864), a doc link no rewritten file cites is written again only when what it says changed (#625).
          if (patch!.go) {
            const cites = new Set(db.prepare('select ae.assertion_id from json_each(?) j cross join evidence e on e.file_id = j.value cross join assertion_evidence ae on ae.evidence_id = e.id').pluck().all(list(pFileIds)) as string[])
            writer.keepMentions(new Set((db.prepare("select id from assertion where adapter in ('doc-links', 'doc-comments')").pluck().all() as string[]).filter((id) => !cites.has(id))))
          } else {
            const touchedIds = new Set(db.prepare(named).pluck().all({ named: list([...old, ...pFileIds]), old: list(old), files: list(pFileIds) }) as string[])
            staleIds = [...new Set([...(db.prepare(stalePasses).pluck().all({ passes }) as string[]), ...touchedIds])]
            // A doc link no re-analysed file names or cites is written again only when what it says changed (#864).
            writer.keepMentions(new Set((db.prepare("select id from assertion where adapter in ('doc-links', 'doc-comments')").pluck().all() as string[]).filter((id) => !touchedIds.has(id))))
          }
          // Positions: the re-analysed files' uses and bindings, and the declarations in them a use reaches. A key no file uses any more loses
          // its declaration; one first used here whose declaration is in another file would need that file's facts, so it builds whole.
          const key = (extractor: string, k: string) => JSON.stringify([extractor, k])
          const was = new Set((db.prepare('select distinct extractor, stable_key from navigation_use where file_id in (select value from json_each(?))').all(list(pFileIds)) as Array<{ extractor: string; stable_key: string }>).map((r) => key(r.extractor, r.stable_key)))
          const now = new Set(patched.results.flatMap((f) => (f.navigation_uses ?? []).map((u) => key(producer.id, u.key))))
          if (db.prepare('select 1 from navigation_declaration where symbol_id in (select value from json_each(?)) and evidence_id not in (select id from evidence where file_id in (select value from json_each(?)))').get(list(old), list(pFileIds))) throw new NotPatchable('another file declares a re-analysed symbol for navigation')
          for (const table of ['navigation_use', 'local_use', 'local_binding']) db.prepare(`delete from ${table} where file_id in (select value from json_each(?))`).run(list(pFileIds))
          db.prepare('delete from navigation_declaration where evidence_id in (select id from evidence where file_id in (select value from json_each(?)))').run(list(pFileIds))
          const usedElsewhere = (k: string) => !!db.prepare('select 1 from navigation_use where extractor = ? and stable_key = ?').get(...(JSON.parse(k) as string[]))
          const added = [...now].filter((k) => !was.has(k) && !usedElsewhere(k))
          for (const k of was) if (!now.has(k) && !usedElsewhere(k)) db.prepare('delete from navigation_declaration where extractor = ? and stable_key = ?').run(...(JSON.parse(k) as string[]))
          writer.positionFacts(patched.results, producer)
          if (added.some((k) => !writer.staged(...(JSON.parse(k) as [string, string])))) throw new NotPatchable('a re-analysed file uses a declaration no file used')
          // A staged key a re-analysed file uses is used; the others are looked up in the other files' uses at once, not a key at a time.
          writer.referencedDeclarations((staged) => {
            const rest = staged.filter((k) => !now.has(key(k.extractor, k.stable_key)))
            const elsewhere = new Set(rest.length ? (db.prepare('select distinct extractor, stable_key from navigation_use where stable_key in (select value from json_each(?))').all(list(rest.map((k) => k.stable_key))) as NavigationKey[]).map((k) => key(k.extractor, k.stable_key)) : [])
            return staged.filter((k) => now.has(key(k.extractor, k.stable_key)) || elsewhere.has(key(k.extractor, k.stable_key)))
          })
          const names = writer.names(pSymbols, files)
          const touched = linked.filter((i) => SEAMS.includes(i.producer.id) || rewritten.has(i.producer.id) ||
            (patch!.go ? i.producer.id === 'syntax' && (files.has(i.rel.site.path) || sites.has(i.rel.site.path))
              : files.has(i.rel.site.path) || names(i)))

          writer.cleanKinds(linked, touched)
          writer.relationships(touched, writeProgress)
        })()
        checkpoints.push(checkpointOnThread(stagingFile))
      } else {
        if (hasBySite) relationships = writer.relationshipDigests(linked)
        statusAndMetrics()
        db.transaction(() => {
          writer.referencedDeclarations()
          writer.relationships(linked, writeProgress)
        })()
      }
      // Ownership names each file's module symbol, whose id no patch changes; a patch that adds or removes a file writes it again, teams and all (#740).
      const reown = !!patch && patch.added.length + patch.removed.length > 0
      if (ownersFile && (!patch || reown)) {
        const rules = parseCodeowners(store.read(hashOf.get(ownersFile)!)!.toString('utf8'))
        db.transaction(() => { if (reown) writer.clearOwnership(); writer.ownership(ownersFile, rules, { id: 'codeowners', version: OWNERSHIP_VERSION, mode: 'no_execution' }) })()
      }
      if (patch) statusAndMetrics()
      // Each doc's inline code and links, matched by name to what the adapters declared (FR820); a generated doc names nothing (FR822).
      const docText = docs.flatMap((d) => { const b = store.read(d.hash); return b && isUtf8(b) && !d.generated ? [{ path: d.path, text: b.toString('utf8') }] : [] })
      // Each declaration's documentation comment, and the code names it links to, matched as a doc's are (FR2340, FR2346).
      const docComments: Producer = { id: 'doc-comments', version: DOC_COMMENTS_VERSION, mode: 'no_execution' }
      const fresh = db.transaction(() => fillDocComments(db, store, (p, range) => writer.docEvidence(p, range, docComments), patchedFiles, writeProgress('documentation comments')))()
      // A patch reads the comments of the re-analysed files only; every other file's references are the ones its snapshot was sealed with.
      const refsByFile = new Map<string, DocRef[]>(patch ? Object.entries(patch.side.doc_refs).filter(([p]) => !patch!.files.has(p)) : [])
      for (const r of fresh) {
        const refs = refsByFile.get(r.path)
        if (refs) refs.push(r)
        else refsByFile.set(r.path, [r])
      }
      const docRefs = patch ? (db.prepare('select path from file order by path').pluck().all() as string[]).flatMap((p) => refsByFile.get(p) ?? []) : fresh
      const mentions = resolveMentions(db, [...docText.flatMap((d) => scanDoc(d.path, d.text)), ...docRefs])
      db.transaction(() => {
        writer.mentions(mentions.recorded.filter((m) => !m.source), { id: 'doc-links', version: DOC_LINKS_VERSION, mode: 'no_execution' })
        writer.mentions(mentions.recorded.filter((m) => m.source && m.target?.id !== m.source), docComments)
      })()
      if (patch) log('debug', 'patch left doc links as they were', { left: writer.left.size, written: mentions.recorded.length - writer.left.size })
      // Hashing needs each file's captured text and the declared spans, so it follows the last write and costs adapters nothing (FR130).
      // The assertions a patch did not write again are gone before the environment variables read the calls of the wrappers.
      db.transaction(() => writer.dropUnwritten(staleIds))()
      // Environment variables: who reads each and where the repository sets it (FR2260 to FR2266). A patch wrote none yet: the files it re-analysed and the ones that had any are read again, and a file with none has none to read.
      if (envKept && !patch!.go && envStale(db, [...patch!.files].map(fileId))) { log('debug', 'patch writes the environment variables again', { reason: 'a re-analysed file holds a hosting resource or calls a wrapper' }); envKept = false; db.transaction(() => writer.clearEnvVars())() }
      const envSources = envKept ? [] : captured.filter((c) => c.role === 'source' && c.language && READ_LANGUAGES.has(c.language) && !notUtf8.has(c.path) && fileResults.get(c.path)?.status === 'ok' && (!patch || patch.files.has(c.path) || envWas.has(c.path) || envWas.has(c.hash))).map((c) => ({ path: c.path, language: c.language!, hash: c.hash }))
      const env = envKept ? { rows: [], incomplete: [] } : envRows(db, envSources, envFiles, (h) => store.read(h))
      if (envKept) log('debug', 'patch left the environment variables as they were', { go: patch!.go })
      if (envKept) { const was = patch!.meta.get('env_vars'); if (was !== undefined) db.prepare("insert into meta (key, value) values ('env_vars', ?)").run(was) }
      else if (env.rows.length || envFiles.length) {
        db.transaction(() => writer.envVars(env.rows, { id: 'env-vars', version: ENV_VARS_VERSION, mode: 'no_execution' }))()
        db.prepare("insert into meta (key, value) values ('env_vars', ?)").run(canonicalJson({ files: Object.fromEntries(envFiles.map((e) => [e.path, e.hash])), incomplete: env.incomplete }))
      }
      if (reownAfter) movedEvidence.push(...db.transaction(() => reownAfter!(false))())
      const citing = movedEvidence.length ? db.prepare('select distinct assertion_id from assertion_evidence where evidence_id in (select value from json_each(?))').pluck().all(JSON.stringify(movedEvidence)) as string[] : []
      fillSites(db, writeProgress('relationship sites'), patch ? [...[...writer.written].filter((id) => !writer.left.has(id) && !writer.unchanged.has(id)), ...citing] : undefined)
      // Teams written again are hashed again, in the ownership file, and the variables, found in the files the pass's evidence is in (#625).
      const hashed = patchedFiles && new Set([...patchedFiles, ...(reown && ownersFile ? [fileId(ownersFile)] : []), ...(db.prepare("select distinct file_id from symbol where file_id in (select file_id from evidence where extractor = 'env-vars') and kind = 'env_var'").pluck().all() as string[])])
      const unreadable = fillBodyHashes(db, store, hashed, writeProgress('body hashes'))
      writeProgress('metrics')()
      const unmeasured = await measuring!.finish(writeProgress('metrics'))
      if (unmeasured.length) log('warning', 'metrics process failed; these files keep not_available metrics', { count: unmeasured.length, paths: unmeasured.slice(0, 20) })
      // Stale mentions need both snapshots' body hashes to pair a rename (FR823). A previous snapshot that cannot be opened has none to report.
      const previous = mentions.unmatched.length ? catalog.currentSnapshot(repo.id) : undefined
      let stale: Stale[] = []
      if (previous) {
        let prev: Database.Database | undefined
        try { prev = openSnapshot(catalog, previous) } catch (e) { log('warning', 'previous snapshot unreadable; no stale doc mentions reported', { snapshot: previous.id, error: String(e) }) }
        try { stale = staleMentions(prev, db, mentions.unmatched, Object.fromEntries(docs.map((d) => [d.path, d.hash]))) } finally { prev?.close() }
      }
      db.prepare("insert into meta (key, value) values ('doc_links', ?)").run(canonicalJson({ docs: Object.fromEntries(docs.map((d) => [d.path, d.hash])), stale }))
      if (Object.keys(redacted).length) db.prepare("insert into meta (key, value) values ('secrets_redacted', ?)").run(canonicalJson(redacted))
      if (unreadable.length) db.prepare("insert into meta (key, value) values ('body_hash_missing', ?)").run(canonicalJson({ count: unreadable.length, paths: unreadable.slice(0, 20) }))
      // A rewritten file's terms are those of the content the copied snapshot had for it (a file it did not index has none), so they are removed
      // by their key, not by reading every term (#625).
      if (patch) {
        const base = openSnapshot(catalog, patch.base)
        let was: Map<string, string | null>
        try { was = new Map(base.prepare('select path, content_hash from file where path in (select value from json_each(?))').raw().all(JSON.stringify([...patch.files])) as Array<[string, string | null]>) } finally { base.close() }
        const drop = db.prepare('delete from term where term = ? and file_id = ?'), unread: string[] = []
        // In one transaction: a delete at a time committed each on its own (#1253).
        db.transaction(() => {
          for (const [p, hash] of was) {
            const bytes = hash ? store.read(hash) : undefined
            if (bytes) for (const t of fileTerms(p, bytes.toString('utf8')).keys()) drop.run(t, fileId(p))
            else if (hash) unread.push(fileId(p))
          }
        })()
        if (unread.length) db.prepare('delete from term where file_id in (select value from json_each(?))').run(JSON.stringify(unread))
        db.prepare('delete from term_file where file_id in (select value from json_each(?))').run(JSON.stringify(pFileIds))
      }
      if (patch) db.prepare('delete from content_bloom where file_id in (select value from json_each(?))').run(JSON.stringify(pFileIds))
      fillTerms(db, store, patchedFiles, writeProgress('search terms'), ready)
      fillBlooms(db, store, patchedFiles, patch ? undefined : await readyBlooms)
      restoreIndexes(db, writeProgress('database indexes'))
      // A key the core had to disambiguate means an adapter named two declarations alike: recorded, never silent (FR147).
      const disambiguated = patch ? mergeDisambiguated((JSON.parse(patch.meta.get('key_disambiguated') ?? '{"keys":[]}') as { keys: Array<[string, string]> }).keys, writer.disambiguated, patch.files, runs.flatMap((r) => r.sources.map((x) => x.path))) : writer.disambiguated
      if (disambiguated.length) db.prepare("insert into meta (key, value) values ('key_disambiguated', ?)").run(canonicalJson({ count: disambiguated.length, truncated: false, keys: disambiguated }))
      if (patch) writeProgress('uncited evidence')()
      // The snapshot a patch copied says what each row it wrote was, so the passes below look only at what the patch changed (#625).
      const withBase = <T>(use: (base: Database.Database) => T): T => { const base = openSnapshot(catalog, patch!.base); try { return use(base) } finally { base.close() } }
      // Past here a patch writes no symbol, edge or assertion: the passes below share what it changed of them.
      if (patch) settleRows(db, ['symbol', 'edge', 'assertion'])
      if (patch) db.transaction(() => { withBase((base) => dropUncited(db, evidenceFiles, [...SEAMS, ...MENTIONS, ...rewritten, ...(reown ? ['codeowners'] : [])], base)); reownAfter?.(true) })()
      if (patch) checkpoints.push(checkpointOnThread(stagingFile))
      // A removed file's rows are gone once nothing cites them; one still cited would name a file the snapshot does not hold.
      if (patch?.removed.length && db.prepare('select 1 from evidence where file_id in (select value from json_each(@f)) union all select 1 from symbol where file_id in (select value from json_each(@f)) limit 1').get({ f: JSON.stringify(patch.removed.map(fileId)) })) throw new NotPatchable('a row still cites a removed file')
      // Build modules a syntax-tier edge ties into a cycle, in an ecosystem whose builds forbid one (FR178).
      writeProgress('module cycles')()
      // A patch counts the module pairs its rewritten assertions bind against those the copy was sealed with, not every assertion again (#625).
      const was = patch?.side.cycle_pairs
      const { cycles, pairs: cyclePairsNow } = moduleCycles(db, was ? () => withBase((base) => patchPairs(db, base, was, (t) => changedRows(db, base, t))) ?? cyclePairs(db) : undefined)
      db.prepare("insert into meta (key, value) values ('ffi_seams', ?)").run(ffiCensus(ffi))
      if (cycles.length) db.prepare("insert into meta (key, value) values ('module_cycles', ?)").run(canonicalJson(cycles))
      const validate = () => { progress({ phase: 'check', stage: 'validate', done: 0, total: 0 }); validation = startValidation(db, store, !!patch, patch && {
        wasHashes: (ids) => withBase((base) => base.prepare('select distinct object_hash from evidence where id in (select value from json_each(?))').pluck().all(JSON.stringify(ids)) as string[]),
        // The symbols it moved, from the rows the passes above shared (FR11702).
        same: () => withBase((base) => (changedRows(db, base, 'symbol') ?? []).filter(({ was, now }) => was && now && Object.keys(was).every((c) => was[c] === now[c])).map((r) => JSON.stringify([r.now!.id]))),
      }) }
      // A whole build's whole-file checks take longest, so they start first; ANALYZE stays on this thread there, beside them.
      if (!patch) validate()
      progress({ phase: 'check', stage: 'aggregates', done: 0, total: 0 })
      // Planner statistics are part of the sealed file, so queries on large snapshots choose the selective index.
      db.exec('drop table resume_batch; drop table resume_meta')
      const aggregated = patch ? withBase((base) => aggregateFiles(db, base)) : undefined
      if (patch && !aggregated) db.exec('delete from file_link; delete from file_stat')
      fillAggregates(db, aggregated)
      progress({ phase: 'check', stage: 'analyze', done: 0, total: 0 })
      // A patched copy keeps the statistics of the snapshot it was copied from (#835). Up to READ_THROUGH_MAX_BYTES it analyses in full the tables a patch wrote
      // (all of them where their rows are not logged), so they equal a cold index's, and a table it did not write keeps the exact statistics it had.
      // A larger file takes a bounded sample of each index instead (#625), which is cheap but not a cold index's numbers.
      const analyses = !patch ? ['ANALYZE'] : fs.statSync(stagingFile).size > READ_THROUGH_MAX_BYTES ? ['pragma analysis_limit = 2000', 'ANALYZE']
        : (db.prepare("select name from main.sqlite_master where type = 'table' and (name in (select tbl from temp.changed_key) or name not in (select substr(name, 16) from temp.sqlite_master where type = 'trigger' and name like 'changed\\_insert\\_%' escape '\\'))").pluck().all() as string[]).map((t) => `ANALYZE main."${t}"`)
      // A patch's ANALYZE runs on its own thread while the rows below are worked out; they are written once it is done, in the order they always were (#625).
      const statistics = patch ? analyseOnThread(db, analyses) : Promise.resolve(analyses.forEach((sql) => db.exec(sql)))
      statistics.catch(() => {})
      // A patch's checks read beside it (WAL gives each reader the file as it was before the statistics); a whole build's started before the aggregates.
      if (patch) validate()
      const metaRows: Array<[string, string]> = []
      progress({ phase: 'check', stage: 'summary and census', done: 0, total: 0 })
      // A patch counts the unresolved assertions it rewrote or removed against the counts the copy was sealed with, not every one again (#625).
      const counted = patch?.side.unresolved
      let sampleNow: ReturnType<typeof patchSample>
      const unresolvedNow = (counted && withBase((base) => {
        const rows = changedRows(db, base, 'assertion')
        const ids = rows && [...new Set(rows.flatMap((r) => [r.was?.id, r.now?.id]).filter((x): x is string => typeof x === 'string'))]
        // And samples them against the copy's sample, not every unresolved assertion again.
        if (ids) sampleNow = patchSample(db, (JSON.parse(patch!.meta.get('summary') ?? '{}') as { unresolved?: { sample?: Parameters<typeof patchSample>[1] } }).unresolved?.sample, ids)
        return ids && patchUnresolved(counted, unresolvedCounts(base, ids), unresolvedCounts(db, ids))
      })) || unresolvedCounts(db)
      // And counts the hubs and call sites from the copy's, through the edges, symbols and assertions it changed (FR11701, FR11702).
      // A symbol a patch moved, or wrote again as it was, keeps its rank; an edge written again as it was keeps its count.
      const RANKED = ['id', 'kind', 'name', 'qualified_name', 'file_id', 'start_byte']
      const inbound = (e?: Record<string, unknown>) => (e?.resolution === 'resolved' && e.type !== 'mentions' ? 1 : 0)
      const summaryWas = patch && JSON.parse(patch.meta.get('summary') ?? '{}') as Partial<SnapshotSummary>
      const summaryNow = summaryWas && withBase((base) => {
        const [edges, symbols, files, assertions] = ['edge', 'symbol', 'file', 'assertion'].map((t) => changedRows(db, base, t))
        const generated = (f?: Record<string, unknown>) => typeof f?.capabilities === 'string' && (JSON.parse(f.capabilities) as { generated?: unknown }).generated === 'true'
        const hubs = summaryWas.hubs && edges && symbols && files && !files.some((r) => r.was && r.now && generated(r.was) !== generated(r.now))
          ? patchHubs(db, base, summaryWas.hubs, [...edges.filter((r) => r.was?.resolution !== r.now?.resolution).flatMap((r) => [r.was?.dst, r.now?.dst]),
            ...symbols.filter((r) => RANKED.some((c) => r.was?.[c] !== r.now?.[c])).flatMap((r) => [r.was?.id, r.now?.id])].filter((x): x is string => typeof x === 'string'),
            edges.reduce((m, r) => { const dst = String((r.was ?? r.now)!.dst); return m.set(dst, (m.get(dst) ?? 0) + inbound(r.now) - inbound(r.was)) }, new Map<string, number>())) : undefined
        const calls = (row?: Record<string, unknown>) => (row?.type === 'calls' ? 1 : 0)
        const call_sites = summaryWas.call_sites !== undefined && assertions ? assertions.reduce((n, r) => n + calls(r.now) - calls(r.was), summaryWas.call_sites) : undefined
        return { hubs, call_sites }
      })
      metaRows.push(['summary', canonicalJson(computeSummary(db, unresolvedNow, sampleNow, summaryNow || undefined))])
      // The language census (FR136): every discovered file in exactly one row, from the final disposition of each.
      const labels = new Map(discovered.map((d) => [d.path, d.census!]))
      const censusFiles = (db.prepare('select path, disposition, disposition_detail as detail, capabilities from file').all() as Array<{ path: string; disposition: string; detail: string | null; capabilities: string }>)
        .map((f) => ({ label: labels.get(f.path)!, disposition: f.disposition, detail: f.detail, capabilities: JSON.parse(f.capabilities) as Record<string, string> }))
      metaRows.push(['census', JSON.stringify(buildCensus(censusFiles, { overrides: process.env.PROOFMESH_CS_ADAPTER ? { csharp: process.env.PROOFMESH_CS_ADAPTER } : {}, failures: Object.fromEntries([...handoffs].filter(([, h]) => h.kind === 'failed').map(([a, h]) => [a, h.reason])) }))])
      const counts = countDispositions((db.prepare('select disposition from file').all() as Array<{ disposition: string }>).map((r) => r.disposition))
      // A file the syntax tier read for a fallback adapter that could not: what the adapter's job reports, kept with the snapshot (FR313).
      const fallbacks = [...handoffs].map(([adapter, h]) => said({ adapter, ...h }))
      if (fellFacts.length) metaRows.push(['fallback_facts', canonicalJson(fellFacts)])
      if (handoffs.size) metaRows.push(['fallbacks', canonicalJson({ handoffs: [...handoffs].map(([adapter, h]) => ({ adapter, ...h })), ...(late ? { syntax: late.manifest } : {}) })])
      const missing = [...partial.values()].reduce((n, p) => n + p.paths.length, 0)
      const partialResult: IndexResult['partial'] = partial.size ? { adapters: [...partial.keys()].sort(), missing, files: runs.filter((r) => partial.has(r.spec.id)).reduce((n, r) => n + r.sources.length, 0) } : undefined
      if (partialResult) metaRows.push(['partial', canonicalJson({ ...partialResult, paths: [...partial.values()].flatMap((p) => p.paths).sort().slice(0, 20), reason: [...partial].map(([a, p]) => `${a}: ${p.reason}`).join('; ') })])
      progress({ phase: 'seal', stage: 'replay facts', done: 0, total: 0 })
      // Failed results can be reused locally even when the sealed file row has no content hash to bind their facts to.
      const sealedHashes = capturedFileHashes(db)
      const portable = runs.filter(r => r !== late && !r.unstartable && !r.initFailure && !r.dead)
        .flatMap(r => cache!.snapshotRows(r.spec.id, r.keys!, hashOf).filter(row => sealedHashes.get(row.path) === row.content))
      metaRows.push(['replay_facts', canonicalJson(portable)])
      // A file that failed by its content (an invalid file, bytes that are not UTF-8) fails the same while its key does, so a patch need not analyse it again.
      // Never one an adapter lost (died, over its memory budget, handed to the syntax tier): those are not cached, and are asked again.
      const failedBy = runs.filter(r => r !== late && !r.unstartable && !r.initFailure && !r.dead)
        .flatMap(r => cache!.snapshotRows(r.spec.id, r.keys!, hashOf).filter(row => { const f = fileResults.get(row.path); return f?.status === 'failed' && f.detail !== DIED && f.detail !== 'memory_budget' && !sealedHashes.has(row.path) }).map(({ adapter, path: p, input, content }) => ({ adapter, path: p, input, content })))
      const failedFacts = [...failedBy, ...[...notUtf8].map((p) => ({ adapter: '', path: p, input: hashOf.get(p)!, content: hashOf.get(p)! }))]
      if (failedFacts.length) metaRows.push(['failed_facts', canonicalJson(failedFacts)])
      await statistics
      const putMeta = db.prepare('insert into meta (key, value) values (?, ?)')
      for (const [k, v] of metaRows) putMeta.run(k, v)
      // The whole-file checks of validate run on their own threads beside the stages since; the seal needs the file to itself.
      progress({ phase: 'seal', stage: 'validation', done: 0, total: 0 })
      await validation!.finish()
      await Promise.all([durable, factsDurable, ...checkpoints.map((c) => c.done)])
      progress({ phase: 'seal', stage: 'publish', done: 0, total: 0 })
      const keys = patch && changedKeys(db)
      // The rows a patch wrote or removed, by table: a measure of its work that time on a busy machine is not (#1253).
      if (keys) log('debug', 'patch changed rows', Object.fromEntries(Object.entries(keys).map(([t, k]) => [t, (JSON.parse(k) as unknown[]).length]).filter(([, n]) => n)))
      await sealAndPublish(catalog, db, stagingFile, snapshotId, repo.id, keepCurrent, patch && { base: patch.base.id, keys: keys! })
      progress({ phase: 'seal', stage: 'patch record', done: 0, total: 0 })
      fs.rmSync(stagingDir(dataDir, snapshotId), { recursive: true, force: true })
      // What the next index needs to patch this snapshot; a snapshot without it is built whole.
      try { writeSide(dataDir, { v: 1, snapshot: snapshotId, workspace: workspaceDigests, shapes: workspaceShapes, uncontained: workspaceUncontained, core: workspaceCore, sites: workspaceSites, doc_refs: Object.fromEntries(refsByFile), relationships, ...(cyclePairsNow ? { cycle_pairs: cyclePairsNow } : {}), unresolved: unresolvedNow }) } catch (e) { log('warning', 'patch record not written; the next index builds whole', { error: String(e) }) }
      progress({ phase: 'seal', stage: 'cache prune', done: 0, total: 0 })
      for (const run of runs) cache.prune(repo.id, run.spec.id, run.keys!.values())
      return settle({ snapshotId, status: 'published', analysisMode, counts, reuse: lock.reuse ?? reuse, ...(builtWhole && !patch ? { built_whole: builtWhole.replace(/\s+/g, ' ') } : {}), ...(patch ? { patched: true as const } : {}), commit: checkout?.git.commit, adapterPeakRssKb: await peaks(), adapterPhaseMs: phases(), adapterBudgets, ...(memoryRestarts.length ? { memoryRestarts } : {}), ...(fallbacks.length ? { fallbacks } : {}), ...(batches.done ? { resumed: batches } : {}), ...(partialResult ? { partial: partialResult } : {}) })
    } catch (e) {
      // The batches the checkpoint holds survive the failure: the next index resumes them, and their facts are in the cache.
      if (db.open && !analysed && e instanceof ProofmeshError && e.details.failed_adapter) {
        try { const kept = (db.prepare('select count(*) as n from resume_batch where batch >= 0').get() as { n: number }).n; { e.details.batches_kept = kept; e.details.batches_total = runs.reduce((n, r) => n + Math.ceil(r.sources.length / BATCH()), 0) } } catch { /* a checkpoint that cannot be read is not reported */ }
      }
      measuring?.stop()
      validation?.stop()
      for (const c of checkpoints) c.stop()
      if (db.open) db.close()
      if (e instanceof NotPatchable) { if (analysed) e.reuse = reuse }
      else catalog.markFailed(snapshotId, storedMessage(e))
      // Only an interruption during analysis is resumable; a run that failed after it starts clean next time.
      if (analysed) fs.rmSync(stagingDir(dataDir, snapshotId), { recursive: true, force: true })
      throw e
    }
  } catch (e) {
    // A patch given up is not the outcome: the whole build that follows is.
    if (!(e instanceof NotPatchable)) outcome = { error: e }
    throw e
  } finally {
    cache?.close()
    for (const p of [...early.values(), ...[...spare.values()].flat()]) p.discard()
    for (const r of runs) { stopHelpers(r); await Promise.all((r.helpers ?? []).map((h) => h.closing)); await (r.closing ?? r.process?.shutdown()) }
    if (jobDir) fs.rmSync(jobDir, { recursive: true, force: true })
    // The outcome is recorded before the lock is free: a reader that finds the lock free and the job still running knows it was interrupted (#130).
    try { if (held && outcome) lock.onSettled?.(outcome) } finally {
      held?.release()
      catalog.close()
    }
  }
}

function countDispositions(dispositions: string[]): IndexResult['counts'] {
  const counts = { discovered: dispositions.length, indexed: 0, excluded_by_rule: 0, unsupported: 0, failed: 0, pending: 0 }
  for (const d of dispositions) counts[d as keyof Omit<IndexResult['counts'], 'discovered'>]++
  return counts
}

/** An assertion a patch asked for and the rows that go with it, each as its statement takes it (#1253). */
type Pending = { row: unknown[]; edge: unknown[][]; candidate: unknown[][]; assertionEvidence: unknown[][] }
const ASSERTION_COLUMNS = ['type', 'origin', 'resolution', 'source_kind', 'source_id', 'target_kind', 'target_id', 'reason', 'detail', 'adapter', 'adapter_version', 'analysis_mode']
/** An assertion's row as the patched copy holds it, with its candidates and the evidence it cites. */
type Copied = Record<string, unknown> & { candidates: string; evidence: string }

/** Turns adapter facts into snapshot rows: IDs, evidence slices, assertions, and traversal edges. */
class FactWriter {
  private localToSymbol = new Map<string, string>()
  private seenEvidence = new Set<string>()
  /** In a patch, the kind a clean index gives the evidence the rewritten relationships cite, by siteKey (#1065). */
  private cleanKind = new Map<string, string>()
  private seenAssertion = new Set<string>()
  private seenExternal = new Set<string>()
  /** Every stable key written so far, so no two symbols of a snapshot share one (FR147). */
  private keys = new Set<string>()
  /** Keys that took a `~n` because an adapter gave two symbols the same one, for the snapshot's meta. */
  readonly disambiguated: Array<[string, string]> = []
  private sizes = new Map<string, number | undefined>()
  private navigationProducers = new Map<string, Producer>()
  private stmt: Record<string, Database.Statement>
  /** Patching (#31): each assertion written, and those whose old edges, evidence and candidates were cleared before it was. */
  readonly written = new Set<string>()
  private cleared = new Set<string>()
  /** Patching (#864): the doc links of the copy a patch may keep as they are. */
  private kept = new Set<string>()
  /** The doc links the patch left as they were: their sites are too (#625). */
  readonly left = new Set<string>()
  /** The relationships a patch left as the copy holds them, sites and all (#1253). */
  readonly unchanged = new Set<string>()
  /** While a patch writes relationships, each assertion's rows wait here, and the evidence they cite in the order it was first asked for (#1253). */
  private pending: Map<string, Pending> | undefined
  private deferred = new Map<string, unknown[]>()

  constructor(
    private readonly db: Database.Database,
    private readonly store: EvidenceStore,
    private readonly scope: string,
    private readonly fileId: (p: string) => string,
    private readonly hashOf: Map<string, string>,
    private readonly configPaths: Set<string>,
    /** Writes into a copy of the previous snapshot: an assertion it already holds is rewritten in place, keeping its row. */
    private readonly patch = false,
  ) {
    // Candidates are replayable from batch journals. Keeping them in a temporary B-tree avoids retaining all declarations in the host heap.
    db.exec('create temp table navigation_input (extractor text, stable_key text, path text, name text, kind text, symbol_id text, start_byte integer, end_byte integer, start_line integer, end_line integer, primary key(extractor,stable_key)) without rowid')
    this.stmt = {
      navigationInput: db.prepare('insert into navigation_input values (?,?,?,?,?,?,?,?,?,?)'),
      navigationAtKey: db.prepare('select * from navigation_input where extractor=? and stable_key=?'),
      overloadDeclaration: db.prepare('select json_extract(detail, ?) from symbol where id=?').pluck(),
      navigationDeclaration: db.prepare('insert into navigation_declaration (extractor,stable_key,evidence_id,name,kind,symbol_id) values (?,?,?,?,?,?)'),
      navigationUse: db.prepare('insert into navigation_use (file_id,line,start_byte,extractor,stable_key,evidence_id) values (?,?,?,?,?,?)'),
      binding: db.prepare('insert into local_binding (file_id, declaration_byte, evidence_id, name, stable_key, kind) values (?,?,?,?,?,?)'),
      localUse: db.prepare('insert into local_use (file_id, line, start_byte, declaration_byte, evidence_id) values (?,?,?,?,?)'),
      // A patch's copy holds the previous snapshot's row: the first write of this index decides its kind, as in a clean index (#874).
      evidence: db.prepare(`insert ${patch ? '' : 'or ignore '}into evidence (id, file_id, object_hash, start_byte, end_byte, start_line, end_line, source_kind, extractor, extractor_version, analysis_mode) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` +
        (patch ? ' on conflict(id) do update set source_kind = excluded.source_kind' : '')),
      symbol: db.prepare('insert into symbol (rowid, id, file_id, kind, name, qualified_name, start_byte, end_byte, start_line, end_line, signature, stable_key, evidence_id, roles, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      fts: db.prepare('insert into symbol_fts (rowid, symbol_id, name, qualified_name) values (?, ?, ?, ?)'),
      assertion: db.prepare('insert into assertion (id, type, origin, resolution, source_kind, source_id, target_kind, target_id, reason, detail, adapter, adapter_version, analysis_mode, site_path, site_byte) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' +
        (patch ? " on conflict(id) do update set type = excluded.type, origin = excluded.origin, resolution = excluded.resolution, source_kind = excluded.source_kind, source_id = excluded.source_id, target_kind = excluded.target_kind, target_id = excluded.target_id, reason = excluded.reason, detail = excluded.detail, adapter = excluded.adapter, adapter_version = excluded.adapter_version, analysis_mode = excluded.analysis_mode, site_path = '', site_byte = 0" : '')),
      assertionEvidence: db.prepare('insert or ignore into assertion_evidence (assertion_id, evidence_id) values (?, ?)'),
      edge: db.prepare('insert into edge (src, type, dst, resolution, assertion_id) values (?, ?, ?, ?, ?)'),
      external: db.prepare('insert or ignore into external_symbol (id, module, name, declarations) values (?, ?, ?, ?)'),
      candidate: db.prepare('insert or ignore into assertion_candidate (assertion_id, symbol_id, rank, reason) values (?, ?, ?, ?)'),
      moduleOf: db.prepare("select s.id from symbol s where s.file_id = ? and s.kind = 'module' order by s.id limit 1"),
      oldAssertion: db.prepare('select type, source_id, target_id from assertion where id = ?'),
      // Every pending assertion's row in one statement, not one a row (#625).
      copiedAssertion: db.prepare(`select a.id, ${ASSERTION_COLUMNS.map((c) => `a.${c}`).join(', ')},
        (select json_group_array(json_array(symbol_id, rank, reason)) from (select symbol_id, rank, reason from assertion_candidate where assertion_id = a.id order by symbol_id)) as candidates,
        (select json_group_array(json_array(id, source_kind)) from (select e.id, e.source_kind from assertion_evidence ae join evidence e on e.id = ae.evidence_id where ae.assertion_id = a.id order by e.id)) as evidence
        from json_each(?) j cross join assertion a on a.id = j.value`),
      dropEdge: db.prepare('delete from edge where src = ? and type = ? and dst = ? and assertion_id = ?'),
      dropAssertionEvidence: db.prepare('delete from assertion_evidence where assertion_id = ?'),
      dropCitation: db.prepare('delete from assertion_evidence where assertion_id = ? and evidence_id = ?'),
      dropCandidates: db.prepare('delete from assertion_candidate where assertion_id = ?'),
      dropAssertion: db.prepare('delete from assertion where id = ?'),
      mentionRow: db.prepare(`select resolution, target_kind, detail,
        (select group_concat(symbol_id) from (select symbol_id from assertion_candidate where assertion_id = ? order by rank)) as candidates,
        (select group_concat(evidence_id) from assertion_evidence where assertion_id = ?) as evidence from assertion where id = ?`),
    }
  }

  private lastSymbolRowid: number | undefined
  private lastSymbolPath: string | undefined

  /** Track resolved input, including a candidate whose local ID now names a different symbol. */
  relationshipDigests(items: Relationship[]): Record<string, string> {
    // Each digest is fed what it was fed a relationship at a time, `JSON.stringify([producer, rel, source, target, candidates])`, but a
    // megabyte at a time, with each producer written once (#625): millions of relationships made it seconds of a one-edit patch.
    const hashes = new Map<string, { hash: Hash; parts: string[]; size: number }>(), producers = new Map<Producer, string>()
    const json = (v: unknown) => (v === undefined ? 'null' : JSON.stringify(v))
    for (const { rel, producer, qualified } of items) {
      if (SEAMS.includes(producer.id)) continue
      // Outside the syntax tier's by-site files, one digest per adapter: one written again whole (#740) may change without another changing.
      const file = bySite(producer.id, rel.site.path) ? rel.site.path : `\n${producer.id}`
      let at = hashes.get(file)
      if (!at) hashes.set(file, at = { hash: createHash('sha256'), parts: [], size: 0 })
      let p = producers.get(producer)
      if (p === undefined) producers.set(producer, p = JSON.stringify(producer))
      const symbol = (local: string | undefined) => local && this.localToSymbol.get(qualified ? local : `${producer.id}:${local}`)
      const text = `[${p},${JSON.stringify(rel)},${json(symbol(rel.source.symbol))},${json(symbol(rel.target?.symbol))},${json(rel.candidates?.map(symbol))}]`
      at.parts.push(text)
      if ((at.size += text.length) > 1 << 20) { at.hash.update(at.parts.join('')); at.parts = []; at.size = 0 }
    }
    return Object.fromEntries([...hashes].map(([file, at]) => [file, at.hash.update(at.parts.join('')).digest('hex')]))
  }

  private assertion(id: string, ...row: unknown[]): void {
    if (this.pending) { this.pending.set(id, { row, edge: [], candidate: [], assertionEvidence: [] }); return }
    if (this.patch && !this.cleared.has(id)) this.clear(id)
    this.written.add(id)
    this.stmt.assertion!.run(id, ...row)
  }

  /** The edges, evidence and candidates an assertion of the previous snapshot had, removed before it is written again or dropped. */
  private clear(id: string): void {
    this.cleared.add(id)
    const old = this.stmt.oldAssertion!.get(id) as { type: string; source_id: string; target_id: string | null } | undefined
    if (!old) return
    if (old.target_id) this.stmt.dropEdge!.run(old.source_id, old.type, old.target_id, id)
    this.stmt.dropAssertionEvidence!.run(id)
    this.stmt.dropCandidates!.run(id)
  }

  private put(table: 'edge' | 'candidate' | 'assertionEvidence', id: string, ...row: unknown[]): void {
    const at = this.pending?.get(id)
    if (at) at[table].push(row)
    else this.stmt[table]!.run(...row)
  }

  /**
   * Writes the relationships a patch gathered, but for those the copy already holds as they are: the same row, candidates and evidence,
   * each of the kind it would be written with. Those are left, and one that only cites other evidence (a re-analysed file's, whose bytes
   * changed) has only its citations replaced, so a patch writes the rows that changed, not every row that names what it re-analysed, and
   * the passes after it read only those (#1253).
   */
  private flush(): void {
    const pending = this.pending!, deferred = this.deferred
    this.pending = undefined
    this.deferred = new Map()
    const writing: Array<[string, Pending, string[] | undefined]> = []
    const copies = new Map((this.stmt.copiedAssertion!.all(JSON.stringify([...pending.keys()])) as Array<Copied & { id: string }>).map((r) => [r.id, r]))
    for (const [id, a] of pending) {
      const was = this.copied(copies.get(id), a)
      const now = [...new Set(a.assertionEvidence.map((r) => r[1] as string))].sort()
      if (was && was.length === now.length && was.every(([ev, kind], i) => ev === now[i] && (!deferred.has(ev) || deferred.get(ev)![7] === kind))) { this.unchanged.add(id); this.written.add(id) }
      else writing.push([id, a, was?.map(([ev]) => ev)])
    }
    // An assertion's detail also names evidence: a call's overload use and declaration, written as a clean index writes them (#1289).
    const named = (a: Pending): string[] => {
      const d = a.row[ASSERTION_COLUMNS.indexOf('detail')]
      if (typeof d !== 'string' || !d.includes('overload_')) return []
      const { overload_declaration: declaration, overload_use: use } = JSON.parse(d) as Record<string, unknown>
      return [declaration, use].filter((e): e is string => typeof e === 'string')
    }
    const cited = new Set(writing.flatMap(([, a]) => [...a.assertionEvidence.map((r) => r[1] as string), ...named(a)]))
    for (const [id, row] of deferred) if (cited.has(id)) { this.stmt.evidence!.run(...row); this.seenEvidence.add(id) }
    let cites = 0
    for (const [id, a, was] of writing) {
      if (was) {
        const now = new Set(a.assertionEvidence.map((r) => r[1] as string))
        for (const ev of was) if (!now.has(ev)) this.stmt.dropCitation!.run(id, ev)
        for (const row of a.assertionEvidence) this.stmt.assertionEvidence!.run(...row)
        this.written.add(id)
        cites++
        continue
      }
      this.assertion(id, ...a.row)
      for (const table of ['edge', 'candidate', 'assertionEvidence'] as const) for (const row of a[table]) this.stmt[table]!.run(...row)
    }
    log('debug', 'patch left relationships as they were', { left: pending.size - writing.length, cited_again: cites, written: writing.length - cites })
  }

  /** The evidence the copy's row of this assertion cites with each one's kind, by id, when its row and candidates are the ones the patch asks for. */
  private copied(old: Copied | undefined, a: Pending): Array<[string, string]> | undefined {
    if (!old || ASSERTION_COLUMNS.some((c, i) => old[c] !== a.row[i])) return undefined
    // Candidates and citations are inserted or ignored: the first of each key is the one written.
    const candidates = new Map<unknown, unknown[]>()
    for (const [, symbol, rank, reason] of a.candidate) if (!candidates.has(symbol)) candidates.set(symbol, [symbol, rank, reason])
    if (old.candidates !== JSON.stringify([...candidates.values()].sort((x, y) => (String(x[0]) < String(y[0]) ? -1 : 1)))) return undefined
    return JSON.parse(old.evidence) as Array<[string, string]>
  }

  /** Removes each of these assertions this patch did not write again. */
  dropUnwritten(ids: string[]): void {
    for (const id of ids) if (!this.written.has(id)) { this.clear(id); this.stmt.dropAssertion!.run(id) }
  }

  /** The symbol ids of a batch whose rows the snapshot being patched already holds, so relationships can name them. */
  mapSymbols(symbols: AnalyzeResponse['symbols'], p: Producer): void {
    for (const s of symbols) this.localToSymbol.set(`${p.id}:${s.local_id}`, this.symbolId(s))
  }

  /**
   * Rewrites the symbols of re-analysed files over their rows in the snapshot being patched, row for row, so each keeps its place.
   * A symbol the files declare anew (an appended export) is inserted in the order a clean index writes: after the symbol before it in its
   * file, or before the one after it. Only the rows from its place to the first free rowid behind them move up a place, in the symbol table
   * and in the full-text index: a clean index leaves free rowids after each file's symbols, so they are its file's own (#1278). A symbol the files no longer declare has its rows deleted:
   * the rows keep a clean index's order, not its rowids, so the gap is left for the next symbol added there (#1278).
   * A file none of whose rows the copy holds (an added file, #740) goes after the rows of the nearest file before it in `order` that has
   * any, else before those of the nearest one after it, the rows behind it moving up once by its count. Refused (the
   * index then builds whole) when a symbol moves, or changes its kind, names or stable key, when no file of `order` has rows to place
   * a new file by, or when a new symbol takes the id of another row. Returns the ids the old rows had.
   */
  patchSymbols(symbols: AnalyzeResponse['symbols'], p: Producer, fileIds: string[], order: string[]): string[] {
    type Old = { rowid: number; id: string; kind: string; name: string; qualified_name: string; stable_key: string }
    const keys = this.stableKeys(symbols)
    const old = this.db.prepare('select rowid, id, kind, name, qualified_name, stable_key from symbol where file_id in (select value from json_each(?)) order by rowid').all(JSON.stringify(fileIds)) as Old[]
    // The old row each symbol keeps, in order; a symbol no old row matches is new, and an old row no symbol keeps is gone.
    const byKey = new Map(old.map((o, i) => [o.stable_key, i]))
    let at = 0
    const was = symbols.map((s) => {
      const i = byKey.get(keys.get(s)!), o = i === undefined ? undefined : old[i]
      if (!o || i! < at || o.kind !== s.kind || o.name !== s.name || o.qualified_name !== s.qualified_name) return undefined
      at = i! + 1
      return o
    })
    const gone = old.filter((o) => !was.includes(o))
    // Rows behind an added file with too few free rowids move once, at the end (#625): each such file is recorded as a move of the rows
    // behind it, and composed. Until then rows keep their rowids, and inserted ones wait at free ones.
    const moves: Record<'symbol' | 'symbol_fts', Array<(r: number) => number>> = { symbol: [], symbol_fts: [] }
    // No row below the lowest place such a file changes moves, so only the rows from there on are read (#625).
    const low = { symbol: Infinity, symbol_fts: Infinity }
    const waiting: Array<{ table: 'symbol' | 'symbol_fts'; which: 'symbol' | 'fts'; temp: number; i: number }> = []
    if (gone.length) this.removeSymbols(gone, symbols.map((s) => this.symbolId(s)))
    const moved = (table: 'symbol' | 'symbol_fts', r: number) => moves[table].reduce((x, f) => f(x), r)
    const fts = new Map(this.ftsRows(old).map((r) => [r.symbol_id, r.rowid]))
    const set = this.db.prepare(`update symbol set id = ?, file_id = ?, start_byte = ?, end_byte = ?, start_line = ?, end_line = ?, signature = ?, evidence_id = ?, roles = ?, detail = ?,
      body_hash = null, body_tokens = null, lines = null, statements = null, cyclomatic = null, max_nesting = null, params = null where rowid = ?`)
    const moveFts = this.db.prepare('update symbol_fts set symbol_id = ? where rowid = ?')
    // A moved symbol can take the id another row still holds, so moved rows give theirs up first.
    const park = this.db.prepare("update symbol set id = '#' || rowid where rowid = ?")
    symbols.forEach((s, i) => { if (was[i] && this.symbolId(s) !== was[i]!.id) park.run(was[i]!.rowid) })
    const values = (s: AnalyzeResponse['symbols'][number]) => {
      if (this.localToSymbol.has(`${p.id}:${s.local_id}`)) throw new AdapterProtocolError(`duplicate symbol ${s.local_id}`)
      const ev = this.evidence(s.path, s.range, this.configPaths.has(s.path) ? 'configuration' : 'declaration', p)
      const overloads = s.detail?.overloads?.map(range => this.evidence(s.path, range, 'declaration', p))
      const detail = s.detail && { ...(s.detail.scip !== undefined ? { scip: s.detail.scip } : {}), ...(s.detail.conditional ? { conditional: s.detail.conditional } : {}), ...(overloads ? { overload_evidence_ids: overloads } : {}) }
      return [this.fileId(s.path), s.range.start_byte, s.range.end_byte, s.range.start_line, s.range.end_line, s.signature, ev, s.roles?.length ? JSON.stringify([...new Set(s.roles)].sort()) : null, detail && Object.keys(detail).length ? JSON.stringify(detail) : null]
    }
    // Where each symbol sits in the symbol table and in the full-text index.
    const place = { symbol: symbols.map((_, i) => (was[i] ? moved('symbol', was[i]!.rowid) : 0)), fts: symbols.map((_, i) => (was[i] ? moved('symbol_fts', fts.get(was[i]!.id)!) : 0)) }
    symbols.forEach((s, i) => {
      const id = this.symbolId(s), o = was[i]
      if (!o) return
      set.run(id, ...values(s), o.rowid)
      if (id !== o.id) moveFts.run(id, fts.get(o.id)!)
      this.localToSymbol.set(`${p.id}:${s.local_id}`, id)
    })
    // Every row from `from` on moves up a place.
    const shift = (table: 'symbol' | 'symbol_fts', which: 'symbol' | 'fts', from: number, by = 1) => {
      moves[table].push((r) => (r >= from ? r + by : r))
      low[table] = Math.min(low[table], from)
      place[which].forEach((r, i) => { if (r >= from) place[which][i] = r + by })
    }
    const settle = () => {
      for (const table of ['symbol', 'symbol_fts'] as const) this.moveRows(table, moves[table], waiting.filter((w) => w.table === table).map((w) => ({ temp: w.temp, to: place[w.which][w.i]! })), low[table])
      moves.symbol = []; moves.symbol_fts = []; waiting.length = 0; low.symbol = Infinity; low.symbol_fts = Infinity
    }
    // The places a file placed by `slot` made for its later symbols.
    let room = 0
    symbols.forEach((s, i) => {
      if (i > 0 && symbols[i - 1]!.path !== s.path) room = 0
      if (was[i]) return
      // The neighbour in its own file that fixes where it goes: the symbol before it, else the old symbol after it.
      const before = i > 0 && symbols[i - 1]!.path === s.path ? i - 1 : -1
      const after = before < 0 ? symbols.findIndex((t, j) => j > i && t.path === s.path && was[j]) : -1
      const id = this.symbolId(s)
      if (this.db.prepare('select 1 from symbol where id = ?').get(id)) throw new NotPatchable('a new symbol takes the id of another row')
      let to: { symbol: number; fts: number }
      if (before < 0 && after < 0) {
        // The free rowids a new file goes to are read from the table, so it holds every row where it belongs first.
        settle()
        const at = this.slot(s.path, order)
        room = symbols.filter((t) => t.path === s.path).length
        to = { symbol: at.symbol, fts: at.fts }
        if (at.room.symbol < room) shift('symbol', 'symbol', to.symbol, room)
        if (at.room.fts < room) shift('symbol_fts', 'fts', to.fts, room)
      } else {
        to = { symbol: before >= 0 ? place.symbol[before]! + 1 : place.symbol[after]!, fts: before >= 0 ? place.fts[before]! + 1 : place.fts[after]! }
        if (!room) {
          // Every row where it belongs first, then the rows between the new symbol's place and the first free rowid behind them move up one:
          // a clean index leaves free rowids after each file's symbols, so they are the file's own (#1278).
          settle()
          for (const [table, which] of [['symbol', 'symbol'], ['symbol_fts', 'fts']] as const) {
            const { at, until } = this.makeRoom(table, to[which], before < 0)
            place[which].forEach((r, j) => { if (r >= at && r < until) place[which][j] = r + 1 })
            to[which] = at
          }
          this.db.prepare('insert into symbol (rowid, id, kind, name, qualified_name, stable_key, file_id, start_byte, end_byte, start_line, end_line, signature, evidence_id, roles, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(to.symbol, id, s.kind, s.name, s.qualified_name, keys.get(s)!, ...values(s))
          this.db.prepare('insert into symbol_fts (rowid, symbol_id, name, qualified_name) values (?, ?, ?, ?)').run(to.fts, id, s.name, s.qualified_name)
          place.symbol[i] = to.symbol
          place.fts[i] = to.fts
          this.localToSymbol.set(`${p.id}:${s.local_id}`, id)
          return
        }
      }
      room = Math.max(0, room - 1)
      const temp = { symbol: this.freeRowid('symbol'), fts: this.freeRowid('symbol_fts') }
      this.db.prepare('insert into symbol (rowid, id, kind, name, qualified_name, stable_key, file_id, start_byte, end_byte, start_line, end_line, signature, evidence_id, roles, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(temp.symbol, id, s.kind, s.name, s.qualified_name, keys.get(s)!, ...values(s))
      this.db.prepare('insert into symbol_fts (rowid, symbol_id, name, qualified_name) values (?, ?, ?, ?)').run(temp.fts, id, s.name, s.qualified_name)
      waiting.push({ table: 'symbol', which: 'symbol', temp: temp.symbol, i }, { table: 'symbol_fts', which: 'fts', temp: temp.fts, i })
      place.symbol[i] = to.symbol
      place.fts[i] = to.fts
      this.localToSymbol.set(`${p.id}:${s.local_id}`, id)
    })
    settle()
    return old.map((o) => o.id)
  }

  /**
   * Where a row goes that belongs before the row at `t` (#1278): `t - 1` when `early` and it is free, else `t`, once the rows from `t` up to
   * the first free rowid behind them have moved up one. `until` is that free rowid: the rows in [at, until) moved.
   */
  private makeRoom(table: 'symbol' | 'symbol_fts', t: number, early: boolean): { at: number; until: number } {
    if (early && t > 1 && !this.db.prepare(`select 1 from ${table} where rowid = ?`).get(t - 1)) return { at: t - 1, until: t - 1 }
    let until = t
    for (const r of this.db.prepare(`select rowid from ${table} where rowid >= ? order by rowid`).pluck().iterate(t) as Iterable<number>) { if (r !== until) break; until++ }
    if (until > t) this.moveRows(table, [(r) => (r >= t && r < until ? r + 1 : r)], [], t, until)
    return { at: t, until }
  }

  private freeRowid(table: 'symbol' | 'symbol_fts'): number {
    return Number(this.db.prepare(`select coalesce(max(rowid), 0) + 1 from ${table}`).pluck().get())
  }

  /**
   * Moves each row of `table` from `low` on to where `moves`, applied in turn, take its rowid, and each waiting row to its place. The rows that
   * move, in runs that move by the same amount, are copied aside, deleted and inserted at their places: each row is written once, where an
   * update of its rowid wrote it twice to pass over the rows it moves onto (#625). Rows that end where they are are not written.
   */
  private moveRows(table: 'symbol' | 'symbol_fts', moves: Array<(r: number) => number>, waiting: Array<{ temp: number; to: number }>, low: number, high = Infinity): void {
    if (!moves.length && !waiting.length) return
    const temps = new Set(waiting.map((w) => w.temp))
    const rows = Number.isFinite(low) ? (this.db.prepare(`select rowid from ${table} where rowid >= ? and rowid < ? order by rowid`).pluck().all(low, Number.isFinite(high) ? high : Number.MAX_SAFE_INTEGER) as number[]).filter((r) => !temps.has(r)) : []
    const by = rows.map((r) => moves.reduce((x, f) => f(x), r) - r)
    const runs: Array<[number, number, number]> = waiting.map((w) => [w.temp, w.temp, w.to - w.temp])
    let moved = 0
    for (let i = 0, j = 0; i < rows.length; i = j) {
      for (j = i + 1; j < rows.length && by[j] === by[i]; j++);
      if (by[i]) { runs.push([rows[i]!, rows[j - 1]!, by[i]!]); moved += j - i }
    }
    if (!runs.length) return
    const names = table === 'symbol' ? this.db.prepare("select name from pragma_table_info('symbol')").pluck().all() as string[] : ['symbol_id', 'name', 'qualified_name']
    const cols = names.join(', ')
    this.db.prepare(`create temp table patch_moved as select t.rowid + (r.value->>2) as moved_to, ${names.map((c) => `t.${c}`).join(', ')}
      from json_each(?) r cross join ${table} t on t.rowid between r.value->>0 and r.value->>1`).run(JSON.stringify(runs))
    const drop = this.db.prepare(`delete from ${table} where rowid between ? and ?`)
    for (const [from, to] of runs) drop.run(from, to)
    this.db.exec(`insert into ${table} (rowid, ${cols}) select moved_to, ${cols} from patch_moved order by moved_to; drop table patch_moved`)
    log('debug', 'patch moved symbol rows', { table, moved, inserted: waiting.length })
  }

  /**
   * The full-text row of each of these symbols: at the symbol's own rowid, where a clean index writes it, and found by reading the index only
   * for a symbol whose row is not there (#625).
   */
  private ftsRows(symbols: Array<{ rowid: number; id: string }>): Array<{ rowid: number; symbol_id: string }> {
    const at = this.db.prepare('select symbol_id from symbol_fts where rowid = ?').pluck()
    const found = symbols.filter((s) => at.get(s.rowid) === s.id).map((s) => ({ rowid: s.rowid, symbol_id: s.id }))
    if (found.length === symbols.length) return found
    const placed = new Set(found.map((f) => f.symbol_id))
    return [...found, ...this.db.prepare('select rowid, symbol_id from symbol_fts where symbol_id in (select value from json_each(?))').all(JSON.stringify(symbols.filter((s) => !placed.has(s.id)).map((s) => s.id))) as Array<{ rowid: number; symbol_id: string }>]
  }

  /**
   * Deletes the symbol and full-text rows of symbols a re-analysed file no longer declares; the rows behind them stay where they are, in the
   * order a clean index writes (#1278). What cited them (relationships, candidates, evidence) is dropped by the caller. Refused when a symbol
   * the file still declares takes the id of one removed: that is a move.
   */
  private removeSymbols(gone: Array<{ rowid: number; id: string }>, declared: string[]): void {
    const ids = new Set(gone.map((g) => g.id))
    if (declared.some((id) => ids.has(id))) throw new NotPatchable('a re-analysed file moves a symbol')
    const ftsRows = this.ftsRows(gone).map((r) => r.rowid)
    if (ftsRows.length !== gone.length) throw new NotPatchable('a removed symbol has out of order full-text rows')
    this.db.prepare('delete from symbol_fts where rowid in (select value from json_each(?))').run(JSON.stringify(ftsRows))
    this.db.prepare('delete from symbol where rowid in (select value from json_each(?))').run(JSON.stringify(gone.map((g) => g.rowid)))
  }

  /**
   * Where the rows of a file that has none go (#740): after those of the nearest file before it in `order` that has rows, else before those of
   * the nearest one after it; with the free rowids there, before the next row, in the symbol table and in the full-text index.
   */
  private slot(file: string, order: string[]): { symbol: number; fts: number; room: { symbol: number; fts: number } } {
    const edge = (f: string, last: boolean) => this.db.prepare(`select rowid, id from symbol where file_id = ? order by rowid ${last ? 'desc' : 'asc'} limit 1`).get(this.fileId(f)) as { rowid: number; id: string } | undefined
    const ftsOf = (id: string) => this.db.prepare('select rowid from symbol_fts where symbol_id = ?').pluck().get(id) as number | undefined
    /** The first free rowid at or before `at` with every row before it below, and how many follow it free. */
    const free = (table: string, at: number) => {
      const from = Number(this.db.prepare(`select coalesce(max(rowid), 0) from ${table} where rowid < ?`).pluck().get(at)) + 1
      const next = this.db.prepare(`select min(rowid) from ${table} where rowid >= ?`).pluck().get(from) as number | null
      return { from, room: next === null ? Infinity : next - from }
    }
    const at = order.indexOf(file)
    let row: { rowid: number; id: string } | undefined, after = false
    for (let j = at - 1; at >= 0 && j >= 0 && !row; j--) { row = edge(order[j]!, true); after = true }
    for (let j = at + 1; at >= 0 && j < order.length && !row; j++) { row = edge(order[j]!, false); after = false }
    const fts = row && ftsOf(row.id)
    if (!row || fts === undefined) throw new NotPatchable('an added file has no row to be placed by')
    const [s, f] = [free('symbol', row.rowid + Number(after)), free('symbol_fts', fts + Number(after))]
    return { symbol: s.from, fts: f.from, room: { symbol: s.room, fts: f.room } }
  }

  /** Replace one file's declarations in its original row range, leaving later files in place; an added file takes a slot, a removed one leaves its range. */
  replaceGoSymbols(symbols: AnalyzeResponse['symbols'], producer: Producer, fileIds: string[], order: string[]): void {
    type Old = { rowid: number; id: string; kind: string; extractor: string }
    const oldAt = this.db.prepare('select s.rowid, s.id, s.kind, e.extractor from symbol s join evidence e on e.id = s.evidence_id where s.file_id = ? order by s.rowid')
    const nextAt = this.db.prepare('select min(rowid) from symbol where rowid > ?').pluck()
    const interleaved = this.db.prepare('select 1 from symbol where rowid between ? and ? and file_id <> ? limit 1')
    const dropSymbol = this.db.prepare('delete from symbol where rowid = ?')
    const dropFts = this.db.prepare('delete from symbol_fts where rowid = ? and symbol_id = ?')
    const byFile = new Map<string, AnalyzeResponse['symbols']>(fileIds.map((id) => [id, []]))
    for (const s of symbols) byFile.get(this.fileId(s.path))!.push(s)
    for (const [file, fresh] of byFile) {
      const old = oldAt.all(file) as Old[]
      const first = old[0]?.rowid, last = old.at(-1)?.rowid
      const modules = fresh.filter((s) => s.kind === 'module')
      // A by-site file declares its module at least, so one with no symbols is removed, and one with no rows is added (#740).
      if (!fresh.length && !old.some((s) => s.extractor !== producer.id)) {
        for (const s of old) {
          if (!dropFts.run(s.rowid, s.id).changes) throw new NotPatchable('a by-site file has out of order full-text rows')
          dropSymbol.run(s.rowid)
        }
        continue
      }
      if (!old.length && modules.length === 1) {
        // A clean index leaves free rowids after each by-site declaration, so an added file of fewer usually fits after the file before it.
        const at = this.slot(fresh[0]!.path, order)
        if (at.symbol !== at.fts || at.room.symbol < fresh.length || at.room.fts < fresh.length) throw new NotPatchable('an added by-site file has no free rows where a clean index writes it')
        this.symbols(fresh, producer, at.symbol)
        continue
      }
      const priorModules = old.filter((s) => s.kind === 'module')
      if (first === undefined || last === undefined || old.some((s) => s.extractor !== producer.id) ||
          modules.length !== 1 || priorModules.length !== 1 || this.symbolId(modules[0]!) !== priorModules[0]!.id) {
        throw new NotPatchable('a by-site file changed its module or has symbols from another pass')
      }
      const next = nextAt.get(last) as number | null
      if ((next !== null && first + fresh.length > next) || interleaved.get(first, last, file)) throw new NotPatchable('a by-site file cannot keep its symbol rows in order')
      for (const s of old) {
        if (!dropFts.run(s.rowid, s.id).changes) throw new NotPatchable('a by-site file has out of order full-text rows')
        dropSymbol.run(s.rowid)
      }
      this.symbols(fresh, producer, first)
    }
  }

  idsOf(symbols: AnalyzeResponse['symbols']): string[] {
    return symbols.map((s) => this.symbolId(s))
  }

  /** Whether a navigation declaration was staged under this key. */
  staged(extractor: string, key: string): boolean {
    return this.stmt.navigationAtKey!.get(extractor, key) !== undefined
  }

  /**
   * Whether a relationship names one of these symbols or files, as its source, its target or a candidate. The test is made once for every
   * relationship of the repository, so it looks each local name up among the few that name these symbols, by producer, and builds no key (#625).
   */
  names(symbols: Set<string>, files: Set<string>): (item: Relationship) => boolean {
    const keys = [...this.localToSymbol].filter(([, id]) => symbols.has(id)).map(([k]) => k)
    const qualified = new Set(keys), byProducer = new Map<string, Set<string>>()
    const local = (item: Relationship): Set<string> => {
      let set = byProducer.get(item.producer.id)
      if (!set) byProducer.set(item.producer.id, set = new Set(keys.filter((k) => k.startsWith(`${item.producer.id}:`)).map((k) => k.slice(item.producer.id.length + 1))))
      return set
    }
    const hit = (named: Set<string>, ref: Rel['source'] | undefined) => !!ref && ((!!ref.symbol && named.has(ref.symbol)) || (!!ref.file && files.has(ref.file)))
    return (item) => {
      const named = item.qualified ? qualified : local(item), r = item.rel
      return hit(named, r.source) || hit(named, r.target) || !!r.candidates?.some((c) => named.has(c))
    }
  }

  private capturedHash(filePath: string, range: { start_byte: number; end_byte: number }): string {
    const hash = this.hashOf.get(filePath)
    if (!hash) throw new AdapterProtocolError(`adapter referenced ${filePath}, which was not captured`)
    const size = this.sizes.has(hash) ? this.sizes.get(hash) : this.sizes.set(hash, this.store.size(hash)).get(hash)
    if (size === undefined || range.end_byte > size || range.start_byte < 0 || range.end_byte <= range.start_byte) {
      throw new AdapterProtocolError(`range ${range.start_byte}-${range.end_byte} does not fit ${filePath}`)
    }
    return hash
  }

  private evidenceId(filePath: string, range: { start_byte: number; end_byte: number }, p: Producer): string {
    const hash = this.capturedHash(filePath, range)
    // A row names the file it is in, so paths with identical bytes each get their own (#1040); the bytes themselves stay shared in the store.
    return derivedId('ev', 24, hash, range.start_byte, range.end_byte, p.id, filePath)
  }

  private evidence(filePath: string, range: { start_byte: number; end_byte: number; start_line: number; end_line: number }, kind: string, p: Producer): string {
    const hash = this.capturedHash(filePath, range)
    const id = this.evidenceId(filePath, range, p)
    if (!this.seenEvidence.has(id)) {
      const row = [id, this.fileId(filePath), hash, range.start_byte, range.end_byte, range.start_line, range.end_line, kind, p.id, p.version, p.mode]
      if (this.pending) { if (!this.deferred.has(id)) this.deferred.set(id, row); return id }
      this.stmt.evidence!.run(...row)
      this.seenEvidence.add(id)
    }
    return id
  }

  /** Stage all candidates from fresh, cached or resumed batches, including targets whose first use may arrive in a later batch. */
  private stageNavigation(files: AnalyzeResponse['file_results'], producer: Producer): void {
    this.navigationProducers.set(producer.id, producer)
    for (const file of files) for (const d of file.navigation_declarations ?? []) {
      const symbol = d.symbol ? this.symbol(producer, d.symbol) : null
      const r = d.range
      this.capturedHash(file.path, r)
      this.stmt.navigationInput!.run(producer.id, d.key, file.path, d.name, d.kind, symbol, r.start_byte, r.end_byte, r.start_line, r.end_line)
    }
  }

  /**
   * Only declarations reachable from an indexed use need a sealed row and evidence. A partial index can omit the target. A patch, which
   * staged only its files' declarations, says which of those a use reaches (`used`), so every use is not read and sorted (#625).
   */
  referencedDeclarations(used?: (staged: NavigationKey[]) => NavigationKey[]): void {
    type Input = AnalyzeResponse['symbols'][number]['range'] & { path: string; name: string; kind: string; symbol_id: string | null }
    const keys = used ? used(this.db.prepare('select extractor,stable_key from navigation_input order by extractor,stable_key').all() as NavigationKey[])
      : this.db.prepare('select distinct extractor,stable_key from navigation_use order by extractor,stable_key').all() as NavigationKey[]
    for (const { extractor, stable_key } of keys) {
      const d = this.stmt.navigationAtKey!.get(extractor, stable_key) as Input | undefined
      if (!d) continue
      const evidence = this.evidence(d.path, d, 'declaration', this.navigationProducers.get(extractor)!)
      this.stmt.navigationDeclaration!.run(extractor, stable_key, evidence, d.name, d.kind, d.symbol_id)
    }
  }

  /** The uses and same-file lexical bindings are committed with their symbol batch. */
  positionFacts(files: AnalyzeResponse['file_results'], producer: Producer): void {
    this.stageNavigation(files, producer)
    for (const file of files) {
      for (const use of file.navigation_uses ?? []) {
        const evidence = this.evidence(file.path, use.range, 'reference_site', producer)
        this.stmt.navigationUse!.run(this.fileId(file.path), use.range.start_line, use.range.start_byte, producer.id, use.key, evidence)
      }
      for (const binding of file.local_bindings ?? []) {
        const fileId = this.fileId(file.path)
        const declaration = this.evidence(file.path, binding.declaration, 'declaration', producer)
        this.stmt.binding!.run(fileId, binding.declaration.start_byte, declaration, binding.name, binding.key, binding.kind)
        for (const site of binding.sites) {
          const evidence = this.evidence(file.path, site, 'reference_site', producer)
          this.stmt.localUse!.run(fileId, site.start_line, site.start_byte, binding.declaration.start_byte, evidence)
        }
      }
    }
  }

  private symbolId(s: AnalyzeResponse['symbols'][number]): string {
    return derivedId('sym', 24, this.scope, s.path, s.kind, s.qualified_name, s.range.start_byte)
  }

  /** Restore the in-memory symbol IDs and temporary navigation candidates of a checkpointed batch. */
  remember(batch: AnalyzeResponse, p: Producer): void {
    for (const s of batch.symbols) this.localToSymbol.set(`${p.id}:${s.local_id}`, this.symbolId(s))
    this.db.transaction(() => this.stageNavigation(batch.file_results, p))()
  }

  /**
   * The stable key of each new symbol. Symbols that share one, whatever adapter made them, are told apart by a hash of their declaration
   * text, `~<8 hex>`, so a duplicate inserted above them renames none (FR147); identical text, or a key an earlier batch already wrote,
   * takes `.2`, `.3` and so on in source order. Adapters avoid this with parameter types, so it is a last resort.
   */
  private stableKeys(symbols: AnalyzeResponse['symbols']): Map<AnalyzeResponse['symbols'][number], string> {
    const base = (s: AnalyzeResponse['symbols'][number]) => `${s.path}#${s.qualified_name}#${s.kind}`
    const groups = new Map<string, Array<AnalyzeResponse['symbols'][number]>>()
    for (const s of symbols) groups.set(base(s), [...(groups.get(base(s)) ?? []), s])
    const text = new Map<string, Buffer | undefined>()
    const digest = (s: AnalyzeResponse['symbols'][number]) => {
      const h = this.hashOf.get(s.path)
      if (!text.has(s.path)) text.set(s.path, h ? this.store.read(h) : undefined)
      return sha256(text.get(s.path)?.subarray(s.range.start_byte, s.range.end_byte) ?? `${s.range.start_byte}`).slice(0, 8)
    }
    const out = new Map<AnalyzeResponse['symbols'][number], string>()
    for (const [key, group] of groups) {
      group.sort((a, b) => a.range.start_byte - b.range.start_byte)
      for (const s of group) {
        let k = key
        if (group.length > 1 || this.keys.has(key)) {
          const h = digest(s)
          k = `${key}~${h}`
          for (let n = 2; this.keys.has(k); n++) k = `${key}~${h}.${n}`
          this.disambiguated.push([key, k])
        }
        this.keys.add(k)
        out.set(s, k)
      }
    }
    return out
  }

  symbols(symbols: AnalyzeResponse['symbols'], p: Producer, firstRowid?: number): void {
    // A resumed adapter sends symbols again that are already written; they take no key.
    const stableKeys = this.stableKeys(symbols.filter((s) => !this.localToSymbol.has(`${p.id}:${s.local_id}`)))
    for (const s of symbols) {
      const key = `${p.id}:${s.local_id}`
      const id = this.symbolId(s)
      // A resumed adapter sends its workspace-wide symbols again; the same symbol twice is that, a different one is a protocol error.
      if (this.localToSymbol.has(key)) {
        if (this.localToSymbol.get(key) === id) continue
        throw new AdapterProtocolError(`duplicate symbol ${s.local_id}`)
      }
      const ev = this.evidence(s.path, s.range, this.configPaths.has(s.path) ? 'configuration' : 'declaration', p)
      const overloads = s.detail?.overloads?.map(range => this.evidence(s.path, range, 'declaration', p))
      const detail = s.detail && { ...(s.detail.scip !== undefined ? { scip: s.detail.scip } : {}), ...(s.detail.conditional ? { conditional: s.detail.conditional } : {}), ...(overloads ? { overload_evidence_ids: overloads } : {}) }
      // Leave space for new by-site (Go, Java, Kotlin, PHP, Ruby) declarations, and before each other file's symbols for the symbols a patch
      // appends to the file before it (#1278), without moving other files' rows.
      this.lastSymbolRowid ??= Number(this.db.prepare('select max(rowid) from symbol').pluck().get())
      const rowid = firstRowid ?? this.lastSymbolRowid + (bySite(p.id, s.path) || s.path !== this.lastSymbolPath ? SYMBOL_GAP : 1)
      if (firstRowid !== undefined) firstRowid++
      this.lastSymbolRowid = rowid
      this.lastSymbolPath = s.path
      this.stmt.symbol!.run(rowid, id, this.fileId(s.path), s.kind, s.name, s.qualified_name, s.range.start_byte, s.range.end_byte, s.range.start_line, s.range.end_line, s.signature, stableKeys.get(s)!, ev, s.roles?.length ? JSON.stringify([...new Set(s.roles)].sort()) : null, detail && Object.keys(detail).length ? JSON.stringify(detail) : null)
      this.stmt.fts!.run(rowid, id, s.name, s.qualified_name)
      this.localToSymbol.set(key, id)
    }
  }

  /**
   * An adapter that died on a file, or failed it, never delivered its symbols, but the facts it gave for other files and the workspace can
   * name them (#843). A fact from such a symbol is left out; one resolved to it is unresolved:not_indexed, and it is no candidate.
   */
  withoutLost(items: Array<{ rel: Rel; producer: Producer }>, lossy: Set<string>, delivered: Set<string>): Array<{ rel: Rel; producer: Producer }> {
    return items.flatMap((item) => {
      const { rel: r, producer: p } = item
      if (!lossy.has(p.id)) return [item]
      const lost = (local: string | undefined) => !!local && !this.localToSymbol.has(`${p.id}:${local}`) && !delivered.has(`${p.id}:${local}`)
      if (lost(r.source?.symbol)) return []
      const candidates = r.candidates?.filter((c) => !lost(c))
      const gone = r.resolution === 'resolved' ? lost(r.target?.symbol) : !!r.candidates?.length && !candidates!.length
      if (gone) { const { target: _, candidates: __, ...rest } = r; return [{ rel: { ...rest, resolution: 'unresolved', reason: 'not_indexed' }, producer: p }] }
      return [candidates?.length === r.candidates?.length ? item : { rel: { ...r, candidates }, producer: p }]
    })
  }

  /** Set while the relationships of a cross-adapter pass are written. */
  private qualified = false

  private symbol(p: Producer, local: string): string {
    // `qualified` rows come from a pass that spans adapters: their ids are already `<adapter>:<local id>`. An adapter's own ids never are decoded.
    const id = this.localToSymbol.get(this.qualified ? local : `${p.id}:${local}`)
    if (!id) throw new AdapterProtocolError(`relationship references unknown symbol ${local}`)
    return id
  }

  private ref(p: Producer, r: Rel['source'] | undefined): { kind: string | null; id: string | null } {
    if (!r) return { kind: null, id: null }
    if (r.symbol) return { kind: 'symbol', id: this.symbol(p, r.symbol) }
    if (r.file) return { kind: 'file', id: this.fileId(r.file) }
    if (r.external) {
      const id = derivedId('ext', 24, r.external.module, r.external.name)
      if (!this.seenExternal.has(id)) { this.stmt.external!.run(id, r.external.module, r.external.name, r.external.declarations ? canonicalJson({ declarations: r.external.declarations, ...(r.external.declaration_count ? { count: r.external.declaration_count } : {}) }) : null); this.seenExternal.add(id) }
      return { kind: 'external', id }
    }
    return { kind: null, id: null }
  }

  /**
   * Removes what `envVars` wrote, so a patch writes it again as a clean index does, last (#797). Nothing here reads every symbol, edge or
   * full-text row (#625): only `envVars` declares a variable, and it and each configuration key of its own cite the pass's evidence in their
   * file, so they are found by that evidence's files; its edges end where its assertions do, so they are found by those targets; and the
   * full-text rows are found by rowid.
   */
  clearEnvVars(): void {
    const declared = this.db.prepare(`select rowid, id from symbol where file_id in (select distinct file_id from evidence where extractor = 'env-vars')
      and (kind = 'env_var' or (kind = 'config_key' and evidence_id in (select id from evidence where extractor = 'env-vars')))`).all() as Array<{ rowid: number; id: string }>
    this.db.exec(`create temp table patch_env (id text primary key) without rowid;
      insert into patch_env select id from assertion where adapter = 'env-vars';
      delete from edge where dst in (select a.target_id from patch_env p cross join assertion a on a.id = p.id cross join symbol s on s.id = a.target_id where s.kind in ('env_var', 'config_key'))
        and assertion_id in (select id from patch_env);
      delete from assertion_evidence where assertion_id in (select id from patch_env);
      delete from assertion where id in (select id from patch_env);
      drop table patch_env`)
    const fts = this.db.prepare('delete from symbol_fts where rowid = ?')
    for (const r of this.ftsRows(declared)) fts.run(r.rowid)
    this.db.prepare('delete from symbol where rowid in (select value from json_each(?))').run(JSON.stringify(declared.map((d) => d.rowid)))
    this.db.exec("delete from evidence where extractor = 'env-vars'")
  }

  /** Removes what `ownership` wrote, teams included, so a patch writes it again as a clean index does: the teams last, in the order it makes them. */
  clearOwnership(): void {
    this.db.exec(`create temp table patch_owned (id text primary key) without rowid;
      insert into patch_owned select id from assertion where adapter = 'codeowners';
      delete from symbol_fts where symbol_id in (select target_id from assertion where id in (select id from patch_owned));
      delete from symbol where id in (select target_id from assertion where id in (select id from patch_owned));
      delete from edge where type = 'owned_by' and src in (select source_id from assertion where id in (select id from patch_owned)) and assertion_id in (select id from patch_owned);
      delete from assertion_evidence where assertion_id in (select id from patch_owned);
      delete from assertion where id in (select id from patch_owned);
      drop table patch_owned`)
  }

  /** Teams from CODEOWNERS, and owned_by from every file module and project to the owners of the last matching rule. */
  ownership(file: string, rules: OwnerRule[], p: Producer): void {
    const teams = new Map<string, string>()
    const lineOf = (r: OwnerRule) => ({ start_byte: r.startByte, end_byte: r.endByte, start_line: r.line, end_line: r.line })
    const team = (owner: string, rule: OwnerRule) => {
      const known = teams.get(owner)
      if (known) return known
      const id = derivedId('sym', 24, this.scope, file, 'team', owner, rule.startByte)
      const range = lineOf(rule)
      this.keys.add(`${file}#${owner}#team`)
      this.stmt.symbol!.run(null, id, this.fileId(file), 'team', owner, owner, range.start_byte, range.end_byte, range.start_line, range.end_line, null, `${file}#${owner}#team`, this.evidence(file, range, 'configuration', p), null, null)
      this.stmt.fts!.run(null, id, owner, owner)
      teams.set(owner, id)
      return id
    }
    for (const s of this.db.prepare("select s.id, f.path from symbol s join file f on f.id = s.file_id where s.kind in ('module', 'project') order by s.id").all() as Array<{ id: string; path: string }>) {
      const rule = ownerRule(rules, s.path)
      if (!rule || !rule.owners.length) continue
      const ev = this.evidence(file, lineOf(rule), 'configuration', p)
      for (const owner of rule.owners) {
        const target = team(owner, rule)
        const id = derivedId('as', 24, this.scope, 'owned_by', s.id, file, rule.startByte, target)
        this.assertion(id, 'owned_by', 'configuration_adapter', 'resolved', 'symbol', s.id, 'symbol', target, null, canonicalJson({ pattern: rule.pattern }), p.id, p.version, p.mode, '', 0)
        this.stmt.edge!.run(s.id, 'owned_by', target, 'resolved', id)
        this.stmt.assertionEvidence!.run(id, ev)
      }
    }
  }

  /** The doc links and comment references of the copy a patch may leave as they are: those that no re-analysed file names or cites (#864). */
  keepMentions(ids: Set<string>): void { this.kept = ids }

  private sameMention(id: string, resolution: string, targetKind: string | null, detail: string, candidates: string[], evidence: string): boolean {
    const row = this.stmt.mentionRow!.get(id, id, id) as { resolution: string; target_kind: string | null; detail: string | null; candidates: string | null; evidence: string | null } | undefined
    return !!row && row.resolution === resolution && row.target_kind === targetKind && row.detail === detail && (row.candidates ?? '') === candidates.join(',') && row.evidence === evidence
  }

  /** The evidence of a range the core read itself, such as a documentation comment (FR2340). */
  docEvidence(filePath: string, range: { start_byte: number; end_byte: number; start_line: number; end_line: number }, p: Producer): string {
    return this.evidence(filePath, range, 'declaration', p)
  }

  /**
   * A doc's mention of a symbol or file: from the doc file, origin documentation and so inferred, or ambiguous with its candidates (FR821).
   * A name a documentation comment links to is a `references` from its symbol instead (FR2346).
   */
  mentions(rows: Mention[], p: Producer): void {
    for (const m of rows) {
      const range = { start_byte: m.start_byte, end_byte: m.end_byte, start_line: m.line, end_line: m.line }, source = m.source ?? this.fileId(m.path), target = m.target
      const type = m.source ? 'references' : 'mentions'
      const id = derivedId('as', 24, this.scope, type, source, m.path, m.start_byte, m.end_byte, target?.id ?? '')
      if (this.seenAssertion.has(id)) continue
      const detail = canonicalJson({ text: m.text, ...(m.more ? { more: String(m.more) } : {}) })
      // A row of the copy that already says this, citing the same evidence, stays as it is.
      if (this.kept.has(id) && this.sameMention(id, target ? 'resolved' : 'ambiguous', target?.kind ?? null, detail, m.candidates ?? [], this.evidenceId(m.path, range, p))) {
        this.seenAssertion.add(id)
        this.written.add(id)
        this.left.add(id)
        continue
      }
      const ev = this.evidence(m.path, range, 'reference_site', p)
      this.seenAssertion.add(id)
      this.assertion(id, type, 'documentation', target ? 'resolved' : 'ambiguous', m.source ? 'symbol' : 'file', source, target?.kind ?? null, target?.id ?? null, target ? null : 'ambiguous', detail, p.id, p.version, p.mode, '', 0)
      if (target) this.stmt.edge!.run(source, type, target.id, 'resolved', id)
      ;(m.candidates ?? []).forEach((c, rank) => this.stmt.candidate!.run(id, c, rank, 'ambiguous'))
      this.stmt.assertionEvidence!.run(id, ev)
    }
  }

  /** One env_var symbol per name, cited at its first definition, else its first read (FR2260), and the rows that read or define it; a dynamic read is unresolved `dynamic_name`. */
  envVars(all: EnvRow[], p: Producer): void {
    const rows = all.filter((r) => r.type !== 'defines_config')
    this.configKeys(all.filter((r) => r.type === 'defines_config'), p)
    const kindOf = (r: EnvRow) => (r.type === 'defines_env' ? 'configuration' : 'reference_site')
    const rangeOf = (r: EnvRow) => ({ start_byte: r.site.start_byte, end_byte: r.site.end_byte, start_line: r.site.line, end_line: r.site.line })
    const first = new Map<string, EnvRow>()
    for (const r of [...rows].sort((a, b) => (a.type === b.type ? (a.site.path === b.site.path ? a.site.start_byte - b.site.start_byte : a.site.path < b.site.path ? -1 : 1) : a.type === 'defines_env' ? -1 : 1))) if (r.name && !first.has(r.name)) first.set(r.name, r)
    const ids = new Map<string, string>()
    for (const [name, r] of first) {
      const id = derivedId('sym', 24, this.scope, r.site.path, 'env_var', name, r.site.start_byte), key = `${r.site.path}#${name}#env_var`
      this.keys.add(key)
      this.stmt.symbol!.run(null, id, this.fileId(r.site.path), 'env_var', name, name, r.site.start_byte, r.site.end_byte, r.site.line, r.site.line, null, key, this.evidence(r.site.path, rangeOf(r), kindOf(r), p), null, null)
      this.stmt.fts!.run(null, id, name, name)
      ids.set(name, id)
    }
    for (const r of rows) {
      const target = r.name ? ids.get(r.name)! : null, range = rangeOf(r)
      const id = derivedId('as', 24, this.scope, r.type, r.source.id, r.site.path, range.start_byte, range.end_byte, target ?? '')
      if (this.seenAssertion.has(id)) continue
      this.seenAssertion.add(id)
      this.assertion(id, r.type, r.origin, target ? 'resolved' : 'unresolved', r.source.kind, r.source.id, target ? 'symbol' : null, target, target ? null : 'dynamic_name', r.detail ? canonicalJson(r.detail) : null, p.id, p.version, p.mode, '', 0)
      if (target) this.stmt.edge!.run(r.source.id, r.type, target, 'resolved', id)
      this.stmt.assertionEvidence!.run(id, this.evidence(r.site.path, range, kindOf(r), p))
    }
  }

  /**
   * The rows that define a configuration key: each leaf of an appsettings file, and each variable of the form `A__B` (#883). A key the code reads is a `config_key`
   * symbol already (names compare without case, as the host's do); one only a file defines is made here, cited at its first definition, the base file's
   * before an environment's. A variable names a key only where the repository has the key.
   */
  configKeys(rows: EnvRow[], p: Producer): void {
    if (!rows.length) return
    const find = this.db.prepare("select id from symbol where kind = 'config_key' and lower(qualified_name) = ? order by id").pluck()
    const rangeOf = (r: EnvRow) => ({ start_byte: r.site.start_byte, end_byte: r.site.end_byte, start_line: r.site.line, end_line: r.site.line })
    const byName = new Map<string, string[]>()
    const key = (name: string) => name.toLowerCase()
    const defined = new Set(rows.filter((r) => r.detail?.form === 'appsettings').map((r) => key(r.name!)))
    const first = (r: EnvRow) => `${r.detail?.environment ? 1 : 0}${r.site.path}\n${String(r.site.start_byte).padStart(12, '0')}`
    for (const r of [...rows].sort((a, b) => (first(a) < first(b) ? -1 : 1))) {
      const k = key(r.name!)
      if (byName.has(k)) continue
      const known = find.all(k) as string[]
      if (known.length) { byName.set(k, known); continue }
      if (!defined.has(k) || r.detail?.form !== 'appsettings') continue
      const id = derivedId('sym', 24, this.scope, r.site.path, 'config_key', r.name!, r.site.start_byte), stable = `${r.site.path}#${r.name}#config_key`
      this.keys.add(stable)
      this.stmt.symbol!.run(null, id, this.fileId(r.site.path), 'config_key', r.name, r.name, r.site.start_byte, r.site.end_byte, r.site.line, r.site.line, null, stable, this.evidence(r.site.path, rangeOf(r), 'configuration', p), null, null)
      this.stmt.fts!.run(null, id, r.name, r.name)
      byName.set(k, [id])
    }
    for (const r of rows) for (const target of byName.get(key(r.name!)) ?? []) {
      const range = rangeOf(r), id = derivedId('as', 24, this.scope, r.type, r.source.id, r.site.path, range.start_byte, range.end_byte, target)
      if (this.seenAssertion.has(id)) continue
      this.seenAssertion.add(id)
      this.assertion(id, r.type, r.origin, 'resolved', r.source.kind, r.source.id, 'symbol', target, null, canonicalJson(r.detail ?? {}), p.id, p.version, p.mode, '', 0)
      this.stmt.edge!.run(r.source.id, r.type, target, 'resolved', id)
      this.stmt.assertionEvidence!.run(id, this.evidence(r.site.path, range, 'configuration', p))
    }
  }

  /** The evidence a relationship's site names, but for its content: a row's id is that of its file, range and producer. */
  private siteKey(path: string, range: { start_byte: number; end_byte: number }, p: Producer): string {
    return `${path}\n${range.start_byte}\n${range.end_byte}\n${p.id}`
  }

  /** The kind of a relationship's site evidence, or undefined when it is not written: a `contains` of a file with no module symbol. */
  private siteKind(r: Rel): string | undefined {
    if (r.type === 'contains' && r.target?.file && !this.stmt.moduleOf!.get(this.fileId(r.target.file))) return undefined
    return r.type === 'calls' ? 'call_site' : r.type === 'imports' ? 'import_statement' : this.configPaths.has(r.site.path) ? 'configuration' : 'reference_site'
  }

  /**
   * A patch writes only the relationships that name what it re-analyses, but one it keeps from the copy can cite the same evidence, and
   * in a clean index the first relationship of all to cite it decides its kind: a reused Angular file's template call is a call_site even
   * where a re-analysed component's reference cites the same range (#1065, as #874 for symbols). A symbol or navigation declaration the
   * copy keeps is written before any relationship, so evidence it cites keeps the copy's kind.
   */
  cleanKinds(all: Array<{ rel: Rel; producer: Producer }>, touched: Array<{ rel: Rel; producer: Producer }>): void {
    if (!touched.length) return
    const paths = new Set(touched.map((i) => i.rel.site.path))
    for (const { rel: r, producer: p } of all) {
      if (!paths.has(r.site.path)) continue
      const kind = this.siteKind(r)
      if (!kind) continue
      for (const range of [r.site.range, ...(r.sites ?? [])]) {
        const key = this.siteKey(r.site.path, range, p)
        if (!this.cleanKind.has(key)) this.cleanKind.set(key, kind)
      }
    }
    const navigation = new Set(this.db.prepare('select evidence_id from navigation_declaration').pluck().all() as string[])
    const copied = this.db.prepare('select source_kind as kind, exists (select 1 from symbol s where s.file_id = e.file_id and s.evidence_id = e.id) as symbol from evidence e where e.id = ?')
    for (const { rel: r, producer: p } of touched) for (const range of [r.site.range, ...(r.sites ?? [])]) {
      const id = this.evidenceId(r.site.path, range, p), row = copied.get(id) as { kind: string; symbol: number } | undefined
      if (row && (row.symbol || navigation.has(id))) this.cleanKind.set(this.siteKey(r.site.path, range, p), row.kind)
    }
  }

  relationships(items: Array<{ rel: Rel; producer: Producer; qualified?: boolean }>, progress: (stage: string) => (done: number, total: number) => void): void {
    if (!this.patch) return this.relationshipRows(items, progress)
    this.pending = new Map()
    this.relationshipRows(items, progress)
    this.flush()
  }

  private relationshipRows(items: Array<{ rel: Rel; producer: Producer; qualified?: boolean }>, progress: (stage: string) => (done: number, total: number) => void): void {
    const imports = new Map<string, { source: string; target: string | null; targetKind: string | null; resolution: string; reason: string | null; group: string; kind: string; detail?: Record<string, unknown>; evidence: string[]; site?: [string, number]; origin: string; p: Producer }>()
    // Each assertion is written with its site, its first evidence by path then byte, so `fillSites` need not look it up (#624); one given evidence after it was written is looked up again.
    const resite = new Set<string>()
    const first = (a: [string, number], b: [string, number] | undefined) => !b || (a[0] === b[0] ? a[1] < b[1] : Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])) < 0) ? a : b
    let written = 0
    const relationships = progress('relationships')
    relationships(0, items.length)
    for (const { rel: r, producer: p, qualified } of items) {
      this.qualified = qualified === true
      if (written % 25000 === 0 && written > 0) relationships(written, items.length)
      written++
      // A `contains` that targets a file means that file's module symbol, which another adapter declared; a file with none is not contained (FR125).
      const module = r.type === 'contains' && r.target?.file ? (this.stmt.moduleOf!.get(this.fileId(r.target.file)) as { id: string } | undefined)?.id : undefined
      if (r.type === 'contains' && r.target?.file && !module) continue
      const kind = this.siteKind(r)!
      const ev = this.evidence(r.site.path, r.site.range, this.cleanKind.get(this.siteKey(r.site.path, r.site.range, p)) ?? kind, p)
      const source = this.ref(p, r.source)
      if (!source.id) throw new AdapterProtocolError(`a ${r.type} relationship must name its source`)
      const resolved = r.resolution === 'resolved' || r.resolution === 'resolved_external'
      const target = module ? { kind: 'symbol', id: module } : resolved ? this.ref(p, r.target) : { kind: null, id: null }
      if (resolved && !target.id) throw new AdapterProtocolError(`a ${r.resolution} ${r.type} relationship must name its target`)
      if (r.resolution === 'resolved_external' && target.kind !== 'external') throw new AdapterProtocolError('resolved_external must target an external symbol')
      if (r.resolution === 'resolved' && target.kind === 'external') throw new AdapterProtocolError('resolved must target a symbol or file in the snapshot')
      if (!resolved && !r.reason && r.resolution === 'unresolved') throw new AdapterProtocolError(`an unresolved ${r.type} relationship must carry a reason`)
      if (r.type === 'imports' && r.resolution !== 'candidate' && r.resolution !== 'ambiguous') {
        // Statements between the same two files are one assertion (AC05) of the strongest kind among them; an import() is its own (FR092).
        const kind = r.detail?.kind ?? '', group = kind === 'dynamic' ? kind : ''
        const key = `${source.id}\n${group}\n${target.id ?? `unresolved:${r.site.path}:${r.site.range.start_byte}`}`
        // An unresolved statement is its own assertion, so it keeps the adapter's detail: the module it names (FR115).
        const entry = imports.get(key) ?? { source: source.id, target: target.id, targetKind: target.kind, resolution: r.resolution, reason: r.reason ?? null, group, kind, ...(!r.detail ? {} : target.id && !r.detail.rule ? (r.detail.basis || r.detail.package_specifier ? { detail: { ...(r.detail.basis ? { basis: r.detail.basis } : {}), ...(r.detail.package_specifier ? { package_specifier: r.detail.package_specifier } : {}) } } : {}) : { detail: r.detail }), evidence: [], origin: r.origin, p }
        if (IMPORT_KINDS.indexOf(kind) < IMPORT_KINDS.indexOf(entry.kind)) entry.kind = kind
        if (p.id === 'typescript' && r.detail?.definition_bindings) {
          entry.detail = { ...entry.detail, [`definition_bindings_${r.site.range.start_byte}`]: r.detail.definition_bindings }
          delete entry.detail.definition_bindings
        }
        entry.evidence.push(ev)
        entry.site = first([r.site.path, r.site.range.start_byte], entry.site)
        imports.set(key, entry)
        continue
      }
      // Keyed by the site's whole span: every call of a chain (a.map().collect()) starts at the receiver, so a start byte alone merged them (FR650).
      const id = derivedId('as', 24, this.scope, r.type, source.id, r.site.path, r.site.range.start_byte, r.site.range.end_byte, target.id ?? '')
      if (!this.seenAssertion.has(id)) {
        const reason = resolved ? null : (r.reason ?? r.resolution)
        let detail = r.detail
        if (r.overload) {
          const { index, callee } = r.overload
          const declaration = this.stmt.overloadDeclaration!.get(`$.overload_evidence_ids[${index}]`, target.id) as string | null
          if (r.type !== 'calls' || r.resolution !== 'resolved' || target.kind !== 'symbol' || !declaration ||
              callee.start_byte < r.site.range.start_byte || callee.end_byte > r.site.range.end_byte ||
              callee.start_line < r.site.range.start_line || callee.end_line > r.site.range.end_line || callee.start_line > callee.end_line) {
            throw new AdapterProtocolError('selected overload must belong to the call target and its callee must lie inside the invocation')
          }
          detail = { ...detail, callee_start: String(callee.start_byte), callee_end: String(callee.end_byte),
            overload_declaration: declaration, overload_use: this.evidence(r.site.path, callee, 'call_site', p) }
        }
        this.assertion(id, r.type, r.origin, r.resolution, source.kind, source.id, target.kind, target.id, reason, detail ? canonicalJson(detail) : null, p.id, p.version, p.mode,
          r.site.path, (r.sites ?? []).reduce((min, s) => Math.min(min, s.start_byte), r.site.range.start_byte))
        if (target.id) this.put('edge', id, source.id, r.type, target.id, r.resolution, id)
        ;(r.candidates ?? []).forEach((c, rank) => this.put('candidate', id, id, this.symbol(p, c), rank, r.resolution))
        this.seenAssertion.add(id)
      } else if (r.sites?.length) resite.add(id)
      this.put('assertionEvidence', id, id, ev)
      // Further sites of the same relationship (protocol 1.3) are more evidence of it: every use, not only the first, has a line.
      for (const range of r.sites ?? []) this.put('assertionEvidence', id, id, this.evidence(r.site.path, range, this.cleanKind.get(this.siteKey(r.site.path, range, p)) ?? kind, p))
    }
    this.qualified = false
    relationships(written, items.length)
    const unsited = this.db.prepare("update assertion set site_path = '', site_byte = 0 where id = ?")
    // A patch fills the site of every assertion it writes; one it leaves keeps the copy's (#1253).
    if (!this.pending) for (const id of resite) unsited.run(id)
    if (!imports.size) return
    const grouped = progress('grouped imports')
    grouped(0, imports.size)
    let imported = 0
    for (const imp of imports.values()) {
      const id = derivedId('as', 24, this.scope, 'imports', imp.source, imp.group, imp.target ?? `unresolved:${imp.evidence[0]}`)
      const reason = imp.target ? null : (imp.reason ?? 'import_unresolved')
      const detail = { ...imp.detail, ...(imp.kind ? { kind: imp.kind } : {}) }
      this.assertion(id, 'imports', imp.origin, imp.target ? imp.resolution : 'unresolved', 'file', imp.source, imp.targetKind, imp.target, reason, Object.keys(detail).length ? canonicalJson(detail) : null, imp.p.id, imp.p.version, imp.p.mode, ...imp.site!)
      for (const ev of imp.evidence) this.put('assertionEvidence', id, id, ev)
      if (imp.target) this.put('edge', id, imp.source, 'imports', imp.target, imp.resolution, id)
      if (++imported % 25000 === 0) grouped(imported, imports.size)
    }
    if (imported % 25000 !== 0) grouped(imported, imports.size)
  }
}

/** Publication contract: every check must pass before a snapshot can be sealed. */
/** The site rows are ordered by, from each assertion's first evidence by path then position, so a page of rows is read in that order without sorting them all (FR234). */
function fillSites(db: Database.Database, progress: (done: number, total: number) => void, only?: Iterable<string>): void {
  // Select the first evidence once for both columns. The left join supplies defaults for assertions without evidence.
  const first = `select f.path, e.start_byte from assertion_evidence ae
    join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    where ae.assertion_id = assertion.id order by f.path, e.start_byte limit 1`
  // Whole builds have consecutive rowids. A patch fills the sites of the assertions it wrote.
  const ids = only ? [...only] : undefined
  // A whole build wrote most sites with their rows: only those left empty are looked up, which an assertion without evidence keeps.
  const sitesRange = ids ? 'id in (select value from json_each(?))' : "rowid > ? and rowid <= ? and site_path = ''"
  const sites = db.prepare(`update assertion set (site_path, site_byte) = (
    select coalesce(path, ''), coalesce(start_byte, 0) from (select 1) left join (${first}) on true
  ) where ${sitesRange}`)
  // Candidates are sparse. Read them once after the sites are filled.
  const candidates = db.prepare(`update assertion_candidate set type = a.type, site_path = a.site_path, site_byte = a.site_byte
    from assertion a where a.id = assertion_candidate.assertion_id${ids ? ' and a.id in (select value from json_each(?))' : ''}`)
  const total = ids?.length ?? (db.prepare('select coalesce(max(rowid), 0) from assertion').pluck().get() as number)
  const batchSize = 10000
  progress(0, total)
  db.transaction(() => {
    for (let start = 0; start < total; start += batchSize) {
      const end = Math.min(start + batchSize, total)
      const args = ids ? [JSON.stringify(ids.slice(start, end))] : [start, end]
      sites.run(...args)
      progress(end, total)
    }
    candidates.run(...(ids ? [JSON.stringify(ids)] : []))
  })()
}
