import { closedSql, meetsSql, nonVirtualSql } from '../meshstore/closed.js'
import { areaOf } from './galaxy.js'
import { findRules, type RuleKind, type RuleRow } from './rules.js'
import { ruleChanges, type RuleChange } from './rule-changes.js'
import { runtimeCalls, absenceNote } from '../observations/calls.js'
import { callGraph, runtimeDependents } from './runtime-calls.js'
import { noRules, parsePolicy, policyFile, type Policy } from './boundary-policy.js'
import { checkBoundaries, violationText, type Violation } from './boundaries.js'
import { readNotebook, type NotebookCell } from '../../../../adapters/syntax/src/notebook.js'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import { queryId, sha256 } from '../core/hash.js'
import { applyLimits, type AppliedLimits } from '../core/limits.js'
import { BUNDLE_FORMAT_VERSION, check, ENVELOPE_VERSION, FACT_EXPORT_VERSION, SNAPSHOT_EXPORT_VERSION } from '../core/schemas.js'
import type { Envelope, Limits, ListQueriesData } from '../core/generated.js'
import { CATALOG_VERSION, Catalog, LEASE_OWNER, lastIndexFailure, noSnapshot, type ImportedSnapshot, type PropertyRead, type SnapshotRow, type TrailEntry } from '../meshstore/catalog.js'
import { FORMAT_VERSION, openSnapshot } from '../meshstore/snapshot.js'
import { PROTOCOL_VERSION } from '../indexer/adapter-host.js'
import { LINK_FORMAT_VERSION } from '../links/index.js'
import { DISPATCH_TYPES, SqliteEdges, trace } from '../meshstore/traversal.js'
import { assertionKey, bySite, byKey, cmp, evidenceKey, hasSites, nodeKey, siteCols, siteOrder, type Sited } from '../meshstore/order.js'
import { staticPropertyReads } from './static-reads.js'
import { externalUsage, type UsageGroup } from './external-usage.js'
import { findQuerySource, WEIGHED } from './query-source.js'
import { EvidenceStore } from '../evidence/store.js'
import { hubsOf, partialLimitations, snapshotScope, snapshotSummary, UNRESOLVED_REASONS } from './summary.js'
import { scopeLimitation } from '../indexer/scope.js'
import type { ModuleCycle } from '../indexer/module-cycles.js'
import { overview } from './overview.js'
import { getEcosystem } from './ecosystem.js'
import { findPractice } from './practices.js'
import { checkConformance } from './conformance.js'
import { querySet } from './set.js'
import { type Basis, basisOf, byBasis, inferredSql } from './basis.js'
import { analyzeImpact, IMPACT_TYPES, structure, type Impact } from './impact.js'
import { mismatchNotes, repoTag, unusedAcross, withWorkspace, workspaceDependents, type Inbound, type Side, type Workspace, type WorkspaceDependent } from './workspace.js'
import { CANDIDATE_TYPES, candidatesFrom, inferredNotes, resolveFollow, sitesNaming } from './inferred.js'
import { ADAPTER_LANGUAGE_NAMES } from '../indexer/language-detect.js'
import { registerTestFilter, hasRoles, isTestCode, isTestPath, parseRoles, rolesSql } from './tests.js'
import { EXECUTING, testReach, type TestRow } from './test-reach.js'
import { changedSymbols, complete, touched, completenessRows, diffLines, inTestCode, projectOf, summaryLine, type Changed } from './completeness.js'
import { coverageOf, type Coverage } from './coverage.js'
import { gitInfo } from '../indexer/discovery.js'
import { findTables, tableReach } from './table-reach.js'
import { tableSchema } from './table-schema.js'
import { planAccess } from './plan-access.js'
import { MIGRATION_NOTE, migrationFindings } from './migration-safety.js'
import { searchSources } from './sources.js'
import { planRename, publicEntry } from './rename.js'
import { planMove } from './move.js'
import { MAX_TERMS, searchConcepts } from './concepts.js'
import { semanticConcepts } from './semantic.js'
import { NOTE_KINDS, notesMatching, resolveRef, resolveRefs, staleness } from './notes.js'
import { verify, type Proposition } from './claims.js'
import { openCursor, queryHash, sealCursor } from './cursor.js'
import { addKeys } from './keys.js'
import { leanName, leanRow, leanText, quote } from './lean.js'
import { leanQueryRows, parseGraphQuery, runGraphQuery, type Param, type QueryRow } from './graph-query.js'
import { perSnapshot } from './per-snapshot.js'
import { generatedLeftOut, generatedPaths, markGenerated, withGeneratedPaths } from './generated-policy.js'
import { Definitions } from './definition-at.js'
import { innermost } from './symbol-at.js'
import { findingDetails, attachFindings, findingCounts, type Attached } from './findings.js'
import { patternFinding, queryPatterns } from './query-patterns.js'
import { transactionBoundaries, transactionFindings } from './transactions.js'
import { loadPiiRules, piiColumns, piiFindings, piiOfSymbol, piiReaders } from './pii.js'
import { ormLoads, reachedColumnReads } from './orm-loads.js'
import { queryObservations } from './query-observations.js'
import { advisoryCounts, classifyAdvisories, CLASSES as ADVISORY_CLASSES, staleFiles, type AdvisoryRow } from './advisories.js'
import { DEFAULT_THRESHOLDS, historyHeader, historyNotes, leanPartner, partners, type Partner, type Thresholds } from './cochanges.js'
import { readHistory, type Window } from '../indexer/history.js'
import { historyNotes as subjectHistoryNotes, historyRows, subjectHistory, type Include } from './symbol-history.js'
import { fileHotspots, hotspotHistory, hotspotNotes, MAX_FILES_PER_COMMIT, symbolChurn, symbolHotspots, type FileHotspot, type SymbolHotspot } from './hotspots.js'
import { findCycles, findEntryPoints, findHubs, findUnused, recordsReferences, type CycleEdge, type EntryPoint, type Hub, type UnusedRow } from './structure.js'
import { contextMap } from './context-map.js'
import { stepKind, subjectsOf } from './subjects.js'
import { generatedNavigation } from '../producer/generates.js'
import { fileClusters } from './clusters.js'
import { duplicateGroups, unchangedTwins } from './duplicates.js'
import { compare, hasBodyHash, side, unreadableFiles } from './compare.js'
import { hasMetrics, METRICS, metricsOf, type Metric, type Metrics } from '../indexer/metrics.js'
import { importersOf, MAX_FILE_BYTES, MAX_SOURCE_BYTES, reachSet, searchStructure, type StructureMatch } from './structure-search.js'
import { loadSchema } from '../core/schemas.js'
import { changes, workingTree } from '../indexer/freshness.js'
import { diagramPoint, projectAnswer, renderDiagram, type DiagramTool, type DiagramFormat, type DiagramHop } from './diagram.js'
import { BUILT_IN_REGISTRY, registryFor } from '../indexer/languages.js'
import { prepare, requireEnabled } from '../verification/prepare.js'
import { verifyRecord, type RunRecord } from '../verification/binding.js'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** What a table's `schema` is and is not (#609). */
const PII_NOTE = 'pii: a column is tagged from an annotation on its entity member (declared) or from its name (inferred), never from its values; .proofmesh/pii.yaml adds annotations and name rules. Endpoints are those whose resolved paths read the tagged member, those an imported run saw read it, and those running a load that is returned whole or selects the column, or raw SQL that names it; a column the ORM does not map to a member, a rename by [Column] or HasColumnName, reflection and serialization of a whole entity are not seen.'
const ACCESS_NOTE = 'access: scans come from an auto_explain log and usage from a statistics export a person imported (observe import-plans, import-index-usage), for the windows and servers they name, and say nothing outside them. candidate_no_covering_index is a candidate to look at, not advice: the planner may be right (a small table, a filter that keeps most rows), the schema section shows only the indexes DDL and migration files declare, and an expression or partial index may serve a filter column. An unused index had no scan in its window and may enforce a constraint or serve a rarer query.'
const SCHEMA_NOTE ='schema: columns, indexes, keys and triggers come from DDL and migration files (SQL, Flyway, Alembic, EF Core, Rails) read without running them, folded in migration order; a statement or call the readers do not know, a value that is not a literal, and anything a script does conditionally or procedurally is missed, so the schema can differ from the live database. The ORM comparison is by member name and inferred.'
/** Unresolved renders rows from the project of a .cshtml view (its first path segment): a controller whose view call the walk could not follow may render it (#1254). */
function unresolvedRendersNear(db: Database.Database, viewPath: string): number {
  if (!viewPath.toLowerCase().endsWith('.cshtml')) return 0
  const top = viewPath.includes('/') ? viewPath.slice(0, viewPath.indexOf('/') + 1) : ''
  return (db.prepare("select count(*) as n from assertion a join symbol s on s.id = a.source_id join file f on f.id = s.file_id where a.type = 'renders' and a.resolution = 'unresolved' and f.path like ? escape '\\'").get(top.replace(/[%_\\]/g, '\\$&') + '%') as { n: number }).n
}

const unresolvedRendersNote = (n: number) => `${n} unresolved renders row${n === 1 ? '' : 's'} in this view's project ${n === 1 ? 'names' : 'name'} a controller whose view call the walk could not follow (a view name passed through a field or object, or past two methods), so a .cshtml with no renderer listed may still be rendered.`

export const TOOLS = ['workspace_status', 'list_repositories', 'list_snapshots', 'list_workspaces', 'find_symbols', 'get_symbol', 'get_relationships', 'trace_paths', 'read_evidence', 'get_overview', 'analyze_impact', 'find_tests', 'search_sources', 'get_memory', 'verify_claim', 'request_index', 'get_job', 'get_claims', 'save_memory', 'get_table_reach', 'get_property_reads', 'get_external_usage', 'find_query_source', 'compare_snapshots', 'list_queries', 'get_ecosystem', 'prepare_verification', 'get_verification', 'impact_completeness', 'get_symbols_at', 'get_definitions_at', 'get_session_trail', 'find_stale_mentions', 'find_unused', 'find_cycles', 'find_entry_points', 'find_hubs', 'get_context_map', 'plan_rename', 'plan_move', 'search_structure', 'search_concepts', 'get_symbol_card', 'query_graph', 'get_findings', 'get_cochanges', 'find_duplicates', 'find_clusters', 'export_graph', 'check_boundaries', 'get_advisories', 'get_orm_loads', 'find_hotspots', 'get_history', 'find_practice', 'get_query_observations', 'check_conformance', 'query_set', 'find_rules'] as const
export type ToolName = (typeof TOOLS)[number]
/** The query tools whose results are code locations: they answer in the lean envelope on request, and by default over MCP (FR099). */
export const LEAN = new Set<string>(['find_symbols', 'search_concepts', 'get_symbol', 'get_symbols_at', 'get_definitions_at', 'get_relationships', 'trace_paths', 'analyze_impact', 'find_tests', 'get_session_trail', 'find_unused', 'find_cycles', 'find_entry_points', 'find_hubs', 'get_context_map', 'search_structure', 'query_graph', 'get_cochanges', 'find_duplicates', 'find_clusters', 'check_boundaries', 'find_hotspots', 'get_history', 'find_rules'])
/** A lean answer is its text; the envelope beside it is what the text was rendered from, for in-process callers. */
export type Answer = Envelope & { text?: string }

/**
 * What each tool may do (FR036). Read tools answer from snapshots and the catalog. Management tools ask the workspace to start or
 * keep something: an index job, a note proposal, a prepared verification. No tool executes repository code: a person approves and
 * runs a verification with the CLI, which is the only importer of the launcher.
 */
export const CAPABILITY: Record<ToolName, ListQueriesData['tools'][number]['capability']> = {
  workspace_status: 'read', list_repositories: 'read', list_snapshots: 'read', list_workspaces: 'read', find_symbols: 'read', get_symbol: 'read', get_relationships: 'read', trace_paths: 'read',
  read_evidence: 'read', get_overview: 'read', analyze_impact: 'read', find_tests: 'read', search_sources: 'read', get_memory: 'read',
  verify_claim: 'read', request_index: 'management', get_job: 'read', get_claims: 'read', save_memory: 'management', get_table_reach: 'read',
  get_property_reads: 'read', get_external_usage: 'read', find_query_source: 'read', compare_snapshots: 'read', list_queries: 'read',
  get_ecosystem: 'read', prepare_verification: 'management', get_verification: 'read', impact_completeness: 'management', get_symbols_at: 'read', get_definitions_at: 'read', get_session_trail: 'read', find_stale_mentions: 'read',
  find_unused: 'read', find_cycles: 'read', find_entry_points: 'read', find_hubs: 'read', get_context_map: 'read', plan_rename: 'read', plan_move: 'read', search_structure: 'read', search_concepts: 'read', get_symbol_card: 'read', query_graph: 'read', get_findings: 'read', get_cochanges: 'read', find_duplicates: 'read', find_clusters: 'read', export_graph: 'read', check_boundaries: 'read', get_advisories: 'read', get_orm_loads: 'read', find_hotspots: 'read', get_history: 'read', find_practice: 'read', get_query_observations: 'read', check_conformance: 'read', query_set: 'read', find_rules: 'read',
}

/**
 * The MCP annotations every listed tool carries (#888). A query tool reads a sealed snapshot: `readOnlyHint`, never destructive, closed-world.
 * `freshness: "strict"` may start an index job, but that writes only Proofmesh's own data directory, as every call writes its query record,
 * and never the repository, so the hint stays true (docs/proofmesh/mcp.md). A management tool starts or stores something and is not read-only;
 * none deletes or overwrites a person's work, and all but prepare_verification (its binding id carries the time) are idempotent.
 */
export function annotationsOf(name: string): { readOnlyHint: boolean; destructiveHint: false; openWorldHint: false; idempotentHint?: boolean } {
  const managed = Object.hasOwn(CAPABILITY, name) && CAPABILITY[name as ToolName] === 'management'
  return managed
    ? { readOnlyHint: false, destructiveHint: false, idempotentHint: name !== 'prepare_verification', openWorldHint: false }
    : { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
}

/**
 * The MCP tool profile that lists each tool (FR420 to FR423). `proofmesh mcp` lists core, the tools most code questions need, so a
 * session starts with a small tool list; `--tools <profile[,profile]>` or `--tools all` lists the others.
 */
export const PROFILE: Record<ToolName, ListQueriesData['tools'][number]['profile']> = {
  workspace_status: 'core', list_repositories: 'core', find_symbols: 'core', get_symbol: 'core', get_symbols_at: 'core', get_relationships: 'core', trace_paths: 'core',
  read_evidence: 'core', get_overview: 'core', analyze_impact: 'core', find_tests: 'core', search_sources: 'core', search_concepts: 'core', list_queries: 'core',
  get_table_reach: 'data', get_property_reads: 'data', get_external_usage: 'data', find_query_source: 'data', get_session_trail: 'data', get_context_map: 'data',
  verify_claim: 'claims', get_claims: 'claims', prepare_verification: 'claims', get_verification: 'claims',
  get_definitions_at: 'extra', list_snapshots: 'extra', list_workspaces: 'extra', get_ecosystem: 'extra', compare_snapshots: 'extra', impact_completeness: 'extra', request_index: 'extra',
  // A maintainer's question after a refactor, like compare_snapshots; workspace_status (core) counts the stale mentions and says how to list them.
  get_job: 'extra', get_memory: 'extra', save_memory: 'extra', find_stale_mentions: 'extra',
  find_unused: 'extra', find_cycles: 'extra', find_entry_points: 'extra', find_hubs: 'extra',
  // Asked before a rename, not for most questions: core's tools/list has little room left, and analyze_impact (core) covers what a change reaches.
  plan_rename: 'extra', plan_move: 'extra',
  // Structural search runs a matcher process over captured source: a question for a pattern, not most questions (#37).
  search_structure: 'extra',
  // What Observatory opens a symbol with (FR1180); an assistant asks get_symbol and get_relationships, so core's list stays as it is.
  get_symbol_card: 'extra',
  // A composed question no typed tool answers in one call: an escape hatch, not for most questions (#36).
  query_graph: 'extra',
  // Imported analyser findings (#30); analyze_impact and find_tests rows in core already carry their count.
  get_findings: 'extra',
  // Files that change together from git history (#239): asked before finishing a change, like impact_completeness.
  get_cochanges: 'extra', find_duplicates: 'extra', find_clusters: 'extra', export_graph: 'extra', check_boundaries: 'extra',
  // Imported OSV advisories (#246); analyze_impact rows in core already carry their count.
  get_advisories: 'extra', get_orm_loads: 'extra',
  // Imported database query observations (#583), set against the tables and ORM call sites the snapshot knows.
  get_query_observations: 'extra',
  // Files and symbols that change most, from git history (#238), weighed by dependents like find_hubs.
  find_hotspots: 'extra',
  // The commits that changed a symbol or file, followed through moves (#240).
  get_history: 'extra',
  // Where a coding practice is adopted across a workspace's repositories (#584); a workspace tool, answered from the members' current snapshots.
  find_practice: 'extra',
  // Declared standards (practice, boundary, data ownership) checked against the code, with the violations new since the previous snapshot (#585).
  check_conformance: 'extra',
  // Many subjects across many repositories in one call, one aggregated row per subject and repository (#588); a tool of its own because core's tools/list has no room for the fields on the single-subject tools.
  query_set: 'extra',
  // Business-rule candidates (guards, thresholds, state checks, declared validators) with the line that enforces each (#605); extra because core has no headroom.
  find_rules: 'extra',
}
/** How a client loads the tools of another profile, said by list_queries, which lists them all (FR422). */
const PROFILES_NOTE = 'Over MCP, proofmesh mcp lists the core profile; start it with --tools <profile[,profile]> (core, data, claims, extra) or --tools all to list the others. A tool outside the profiles it was started with answers INVALID_ARGUMENT naming its profile.'

/** The version of every public contract this build speaks (FR037, FR076); COMPATIBILITY.md states the same versions and their policy. */
export const CONTRACT: ListQueriesData['contract'] = {
  envelope: ENVELOPE_VERSION, snapshot_format: FORMAT_VERSION, link_format: LINK_FORMAT_VERSION, adapter_protocol: PROTOCOL_VERSION,
  bundle_format: BUNDLE_FORMAT_VERSION, snapshot_export: SNAPSHOT_EXPORT_VERSION, fact_export: FACT_EXPORT_VERSION, catalog_migration: CATALOG_VERSION,
}

/** What a snapshot's references capability means for an answer, said once per snapshot. */
const referencesNote = (capability: string): string | null =>
  capability === 'complete' ? null
  : capability === 'partial' ? 'References other than calls and imports are recorded only where an adapter supports them (C# uses of repository declarations, TypeScript uses of repository types, Python uses of repository classes and functions); elsewhere a missing reference is not evidence of no use.'
  : 'References other than calls and imports are not analysed for this snapshot.'
const TRUNCATED = 'Results were truncated and this tool does not page; narrow the query or raise the limits.'
/** A paged tool cut short by something other than its rows (a depth or a timeout) has no next page to offer. */
const NARROW = 'Results were truncated; narrow the query or raise the limits.'
const CONTINUED = 'Results were truncated; pass completion.next_cursor as cursor to get the next page.'

type DiagramContext = { traceEnds?: string[]; impact: Map<string, DiagramHop & { to: string }>; completeness: Map<string, DiagramHop> }
type Ctx = { boundaryPolicy?: Policy; diagram?: DiagramContext; edit?: Envelope['edit']; dataDir: string; db: Database.Database; catalog: Catalog; snapshot: SnapshotRow; limits: AppliedLimits; started: number; store: EvidenceStore; repo: { id: string; name: string; root: string }; page: { offset: number; query: string }; compact: boolean; lean: boolean }
/** Lean leaves out the standing notes, so a lean answer that asks for references says what the snapshot records of them. */
/** An interface or a type alias: code uses it by naming it as a type, which is a reference and never a call. */
const isTypeSubject = (db: Database.Database, id: string): boolean => !!db.prepare("select 1 from symbol where id = ? and kind in ('interface', 'type_alias')").get(id)
/** A C# method a message bus can run by convention (Handle, HandleAsync or Consume on a *Handler class) that no dispatch reaches (#1009). */
const conventionalHandlerNote = (db: Database.Database, ids: string[]): string[] => {
  const sp = ids.map(() => '?').join(',')
  const hit = db.prepare(`select 1 from symbol s join file f on f.id = s.file_id where s.id in (${sp}) and f.path like '%.cs' and s.kind in ('method', 'function') and s.name in ('Handle', 'HandleAsync', 'Consume') and s.qualified_name like '%Handler.%'`).get(...ids)
  if (!hit || db.prepare(`select 1 from assertion where target_id in (${sp}) and type = 'dispatches_to' and resolution = 'resolved'`).get(...ids)) return []
  return ['This looks like a handler a message bus runs by convention (a Handle, HandleAsync or Consume method on a *Handler class): conventional dispatch is modelled only through a recognised bus (an IMessageBus, IBus or similar, InvokeAsync, SendAsync or PublishAsync with a new message), so callers through any other bus are not shown.']
}
const leanReferencesNote = (ctx: Ctx, types: readonly string[]): string[] => {
  const note = ctx.lean && types.includes('references') ? referencesNote(snapshotSummary(ctx.db, ctx.snapshot.id).capabilities.references) : null
  return note ? [note] : []
}
type Boundary = { assertion_id: string; type: string; reason: string; path: string; line: number; from_id: string; calls_name?: boolean }
type Partial = {
  data: Record<string, unknown>
  evidence_ids?: string[]
  /** count and by_reason cover every matching site when items is only a sample. */
  unresolved?: { scope: 'query'; items: Boundary[]; count?: number; by_reason?: Record<string, number> }
  stop_reasons?: Array<'max_rows' | 'max_depth' | 'max_bytes' | 'timeout'>
  limitations?: string[]
  /** The arrays in `data` (dotted paths, in order) that may be shortened to fit the byte budget; the last keeps at least `keep` items. */
  shrink?: string | string[]
  keep?: number
  /** The list a cursor pages when it is not the first shrink key (what the cursor continues from is what is shown of it). */
  paged?: string
  /** Called after each cut, so fields derived from the shortened lists follow them. */
  prune?: (data: Record<string, unknown>) => void
  /** True when the shrink list was cut at max_rows: a tool in PAGED then gets a cursor to the rest. */
  more?: boolean
  /** A continuation the tool computed itself, in its own units (search_sources: whole files scanned); null when the scan finished. */
  next_offset?: number | null
  /** The rows the shrink list holds uncut, sent as completion.total. */
  total?: number
  /** The lean rows of `data` as it stands after any cut, one per item of the first shrink list (FR096). */
  lean?: (data: Record<string, unknown>) => string[]
  /** What a lean header adds after the tool's name, such as the snapshot's commit. */
  header?: string
}

/** Tools whose shrink list has a total order and honours ctx.page.offset, so a cursor continues it with no omission or duplicate. */
const PAGED = new Set<ToolName>(['get_symbols_at', 'get_definitions_at', 'find_symbols', 'get_relationships', 'search_sources', 'workspace_status', 'find_tests', 'impact_completeness', 'find_unused', 'find_cycles', 'find_entry_points', 'get_context_map', 'search_structure', 'find_duplicates', 'find_clusters', 'check_boundaries', 'find_hotspots', 'get_history', 'find_rules', 'get_table_reach'])
/** Tools that answer over a workspace's link file rather than one repository snapshot (A28). None yet in this file; get_ecosystem joins at integration. */
export const WORKSPACE_SCOPED = new Set<ToolName>(['find_practice', 'query_set', 'check_conformance'])

/** Options a long-lived caller passes: the snapshots it already sent a full envelope for, which later answers send compact, and the MCP session's id. */
export type ToolSession = { edit?: Envelope['edit']; fullSent: Set<string>; id?: string }

export function runTool(dataDir: string, tool: string, input: Record<string, unknown>, session?: ToolSession, signal?: AbortSignal): Answer {
  // shortcut: cancellation is honoured only before a query starts; a query runs synchronously to its answer or its deadline
  // (timeout_ms), so a cancellation that arrives meanwhile is seen after it ends. Run queries off the event loop if that proves too coarse.
  if (signal?.aborted) throw new ProofmeshError('CANCELLED', `the ${tool} request was cancelled before it ran`)
  if (!(TOOLS as readonly string[]).includes(tool)) throw new ProofmeshError('NOT_FOUND', `unknown tool ${tool}`)
  if (tool === 'export_graph' && ['csv', 'graphml'].includes(String(input?.format))) throw new ProofmeshError('INVALID_ARGUMENT', 'For a whole-snapshot export use proofmesh export <repository> --format graphml|csv --out PATH')
  const problem = check(`tools/${tool}.input.schema.json`, input ?? {})
  if (problem) throw new ProofmeshError('INVALID_ARGUMENT', `invalid input: ${problem}; ${tool} accepts ${Object.keys((loadSchema(`tools/${tool}.input.schema.json`) as { properties?: Record<string, unknown> }).properties ?? {}).join(', ')}`)
  if (tool === 'export_graph') {
    const { tool: name, input: query } = input.query as { tool: DiagramTool; input: Record<string, unknown> }
    const problem = check(`tools/${name}.input.schema.json`, query)
    if (problem) throw new ProofmeshError('INVALID_ARGUMENT', `invalid ${name} query: ${problem}`)
    input = { ...input, repository_id: input.repository_id ?? query.repository_id, snapshot_id: input.snapshot_id === undefined ? query.snapshot_id : input.snapshot_id }
  }
  // get_context_map's budget_bytes is its answer's max_bytes, so the cut that holds every answer to max_bytes holds it (FR922).
  const out = answer(dataDir, tool as ToolName, tool === 'get_context_map' ? { ...input, limits: { ...(input.limits as object | undefined), max_bytes: input.budget_bytes ?? CONTEXT_BUDGET } } : input, session)
  // An answer that breaks its own schema is a defect: refused as one rather than sent as if it were right (FR037). A lean answer's
  // text is rendered from the envelope checked here.
  const { text: _text, ...env } = out
  const wrong = check('envelope.schema.json', env) ?? check(`tools/${tool}.data.schema.json`, out.data)
  if (wrong) throw new ProofmeshError('INTERNAL_ERROR', `the ${tool} answer does not match its schema: ${wrong}`)
  // Only an answer that was sent counts as the snapshot's full envelope for this session.
  if (out.envelope === undefined && out.snapshot) session?.fullSent.add(out.snapshot.id)
  return out
}

function answer(dataDir: string, tool: ToolName, input: Record<string, unknown>, session?: ToolSession): Answer {
  // A workspace tool answers from a sealed link file and its member snapshots, not from one repository (A28).
  if (tool === 'get_ecosystem') return getEcosystem(dataDir, input)
  if (tool === 'find_practice') return findPractice(dataDir, input)
  if (tool === 'query_set') return querySet(dataDir, input)
  if (tool === 'check_conformance') return checkConformance(dataDir, input)
  // Catalog tools need no repository: they are how a caller finds one.
  if (tool === 'list_repositories' || tool === 'list_snapshots' || tool === 'list_workspaces' || tool === 'get_job' || (tool === 'list_queries' && !input.repository_id && !input.cursor)) {
    const catalog = Catalog.open(dataDir)
    try {
      if (tool === 'list_queries' && catalog.repositories().length === 1) return runRepositoryTool(dataDir, tool, input)
      return catalogTool(catalog, tool, input)
    } finally {
      catalog.close()
    }
  }
  return runRepositoryTool(dataDir, tool, input, session)
}

function catalogTool(catalog: Catalog, tool: ToolName, input: Record<string, unknown>): Envelope {
  const { applied, limitations: clampNotes } = applyLimits(input.limits as Limits | undefined)
  let data: Record<string, unknown>, limitations: string[]
  if (tool === 'get_job') {
    // A job is read from the catalog, so a first index, which has no snapshot yet, can be followed.
    const job = catalog.job(String(input.job_id))
    const repo = input.repository_id ? catalog.repository(String(input.repository_id)) : null
    if (!job || (repo && job.repository_id !== repo.id)) throw new ProofmeshError('NOT_FOUND', `no index job ${String(input.job_id)} for this repository`)
    data = { job }
    limitations = job.state === 'interrupted' ? ['The process running this job stopped before finishing; request a new index.'] : job.state === 'running' ? ['A running job refreshes progress_at every 5 seconds; if it stops moving for a minute, the run is stuck rather than slow.'] : []
  } else if (tool === 'list_snapshots') {
    // The snapshots a query can pin: what the Observatory's snapshot picker shows, for any client (FR055).
    const repo = catalog.resolveRepository(input.repository_id as string | undefined), current = catalog.currentSnapshot(repo.id)?.id
    // The commit the root has checked out now, so a caller can pick the snapshot of the code in front of it (FR1740).
    const head = fs.existsSync(repo.root) ? gitInfo(repo.root).commit : undefined
    data = {
      repository_id: repo.id,
      snapshots: catalog.publishedSnapshots(repo.id).map((s) => {
        const git = gitOfSnapshot(catalog, s)
        return { id: s.id, published_at: s.published_at, analysis_mode: s.analysis_mode, current: s.id === current, matches_head: head && git?.commit ? git.commit === head : null, git, ...countsOfSnapshot(catalog, s) }
      }),
    }
    limitations = ['Pass a snapshot id as snapshot_id to answer from that snapshot; retired snapshots are not listed.']
  } else if (tool === 'list_workspaces') {
    data = { workspaces: catalog.workspaces().map((w) => ({ name: w.name, linked: !!catalog.latestLinkFile(w.name), members: w.members.map((id) => ({ repository_id: id, name: catalog.repository(id).name })) })) }
    limitations = ['Pass a workspace name to get_ecosystem for its members, links and boundaries.']
  } else if (tool === 'list_repositories') {
    const all = catalog.repositories().map((r) => {
      const snap = catalog.currentSnapshot(r.id)
      const vcs = snap ? gitOfSnapshot(catalog, snap) : null
      return { id: r.id, name: r.name, root: r.root, root_exists: fs.existsSync(r.root), snapshot: snap ? { id: snap.id, published_at: snap.published_at!, commit: vcs?.commit ?? null, ref: vcs?.ref ?? null } : null }
    })
    const repositories = input.include_missing === true ? all : all.filter((r) => r.root_exists)
    data = { repositories }
    limitations = ['Pass a repository id as repository_id to every other tool.', ...(all.length > repositories.length ? [`${all.length - repositories.length} registered repositories whose root no longer exists are left out; pass include_missing true to list them.`] : [])]
  } else {
    const limit = Math.min(Number(input.limit ?? 50), applied.max_rows)
    const records = catalog.queryRecords({ tool: input.tool as string | undefined, limit })
    data = { tools: toolCatalog(), contract: CONTRACT, records }
    limitations = ['Records of every registered repository, newest first; pass repository_id for one. Records hold the hash of each query input, never its text or its result.', PROFILES_NOTE]
  }
  return {
    schema_version: ENVELOPE_VERSION, query_id: queryId(), tool, snapshot: null, freshness: { mode: 'snapshot', status: 'catalog' }, coverage: null, data, evidence_ids: [],
    unresolved: { count: 0, scope: 'query', sample: [], by_reason: {} },
    completion: { truncated: false, stop_reasons: [], timed_out: false, next_cursor: null },
    limits: { requested: (input.limits as Limits | undefined) ?? {}, applied }, limitations: [...clampNotes, ...limitations],
    ...(input.envelope === 'compact' ? { envelope: 'compact' as const } : {}),
  }
}

function gitOfSnapshot(catalog: Catalog, snap: SnapshotRow): { commit?: string; ref?: string } | null {
  try {
    const db = openSnapshot(catalog, snap)
    try { return JSON.parse((db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') } finally { db.close() }
  } catch {
    return null
  }
}

/** A snapshot's symbols, relationships and unresolved relationships as compare_snapshots counts each side, or nulls when its file cannot be read (FR1760). */
function countsOfSnapshot(catalog: Catalog, snap: SnapshotRow): { symbols: number | null; relationships: number | null; unresolved: number | null } {
  try {
    const db = openSnapshot(catalog, snap)
    try { const { symbols, relationships, unresolved } = side(db, snap.id, snap.published_at ?? ''); return { symbols, relationships, unresolved } } finally { db.close() }
  } catch {
    return { symbols: null, relationships: null, unresolved: null }
  }
}

const toolCatalog = () => TOOLS.map((name) => ({
  name, description: String(loadSchema(`tools/${name}.input.schema.json`).description ?? name),
  input_schema: `tools/${name}.input.schema.json`, data_schema: `tools/${name}.data.schema.json`, paged: PAGED.has(name), workspace_scoped: WORKSPACE_SCOPED.has(name), capability: CAPABILITY[name], profile: PROFILE[name],
}))

function runRepositoryTool(dataDir: string, tool: string, input: Record<string, unknown>, session?: ToolSession): Answer {
  const catalog = Catalog.open(dataDir)
  try {
    const repo = catalog.resolveRepository(input.repository_id as string | undefined)
    const strict = input.freshness === 'strict'
    if (strict && (input.snapshot_id || input.cursor)) {
      throw new ProofmeshError('INVALID_ARGUMENT', 'strict freshness answers from the working tree; it cannot be combined with snapshot_id or cursor', { detail: 'strict_with_pinned_snapshot' })
    }
    const rulesFile = tool === 'check_boundaries' ? policyFile(catalog, repo) : undefined
    const boundaryPolicy = rulesFile ? parsePolicy(rulesFile) : undefined
    const query = queryHash(tool, tool === 'check_boundaries' ? { ...input, rules_hash: boundaryPolicy?.hash ?? null } : input)
    const cursor = typeof input.cursor === 'string' ? openCursor(dataDir, input.cursor, { tool, repo: repo.id, query, snapshot: input.snapshot_id as string | undefined }) : null
    const pinned = cursor?.snap ?? (input.snapshot_id as string | undefined)
    const snapshot = pinned ? catalog.snapshot(pinned) : catalog.currentSnapshot(repo.id)
    // A snapshot of another repository is refused, naming its owner, rather than answered as if it were this repository's (FR015).
    if (snapshot && snapshot.repository_id !== repo.id) {
      const owner = catalog.repositories().find((r) => r.id === snapshot.repository_id)
      throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', `snapshot ${snapshot.id} belongs to repository ${snapshot.repository_id}${owner ? ` (${owner.name})` : ''}, not ${repo.id} (${repo.name}); pass that repository_id, or a snapshot of ${repo.name}`, { detail: 'other_repository', repository_id: snapshot.repository_id })
    }
    if (!snapshot) throw noSnapshot(catalog, repo.id)
    const db = openSnapshot(catalog, snapshot)
    try {
      const { applied, limitations } = applyLimits(input.limits as Limits | undefined)
      // Test code is recognised by path and by a symbol's roles in SQL, so a filter keeps the paging order intact; a call with the path alone judges the file.
      registerTestFilter(db)
      // Lean leaves out what compact leaves out: it states only this answer's limitations.
      const lean = input.envelope === 'lean'
      const ctx: Ctx = { boundaryPolicy, edit: session?.edit, dataDir, db, catalog, snapshot, limits: applied, started: Date.now(), store: new EvidenceStore(dataDir), repo: { id: repo.id, name: repo.name, root: repo.root }, page: { offset: cursor?.offset ?? 0, query }, compact: lean || input.envelope === 'compact' || (input.envelope === undefined && !!session?.fullSent.has(snapshot.id)), lean }
      const freshness = strict ? strictFreshness(ctx, repo.root) : SNAPSHOT_FRESHNESS
      // Every row that names a file the policy flags generated says so, in the data and in a lean row (FR292).
      const generated = generatedPaths(db)
      const named = withNamedIds(db, tool, input)
      const out = withGeneratedPaths(generated, () => {
        const result = IMPL[tool as ToolName](ctx, named)
        // A comparison tags each side from its own snapshot, inside the tool.
        if (tool !== 'compare_snapshots') markGenerated(result.data, generated)
        const env = envelope(ctx, tool as ToolName, input.limits as Limits | undefined, result, limitations, freshness)
        // An unresolved sample names a file too (FR292).
        for (const s of env.unresolved.sample) if (generated.has(s.file)) s.generated = true
        return env
      })
      // Only what list_queries reports: never the input or the result (NFR008). An MCP session's query keeps its subjects too, where a
      // person turned recording on: symbol ids and paths, never text (#50).
      const subjects = session?.id && catalog.trailRecording(repo.id) ? subjectsOf(db, tool, named, out.data) : null
      catalog.recordQuery({ query_id: out.query_id, tool, repository_id: repo.id, snapshot_id: snapshot.id, duration_ms: Date.now() - ctx.started, truncated: out.completion.truncated, input_hash: query },
        subjects ? { session_id: session!.id!, symbols: subjects.symbols, paths: subjects.paths, ...(subjects.base && subjects.base !== snapshot.id ? { snapshot_id: subjects.base } : {}) } : undefined)
      return out
    } finally {
      db.close()
    }
  } finally {
    catalog.close()
  }
}

/** What every answer from an imported snapshot says: where it came from, that it is only as honest as its producer, and which files were stale. */
function importedLimitation(id: string, i: ImportedSnapshot): string {
  const o = i.origin, shown = i.stale.slice(0, 10)
  return `imported: snapshot ${id} was built elsewhere (${o.writer}, repository ${o.repository_name}, exported ${o.exported_at}) and imported ${i.imported_at}; its facts are only as honest as the data directory that built it. `
    + (i.stale.length ? `${i.stale.length} file${i.stale.length === 1 ? '' : 's'} differed from the working tree on import, so answers about ${i.stale.length === 1 ? 'it' : 'them'} are stale: ${shown.join(', ')}${i.stale.length > shown.length ? `, and ${i.stale.length - shown.length} more` : ''}. Index the repository to replace it with a snapshot built here.` : 'Every file it read matched the working tree on import.')
}

const SNAPSHOT_FRESHNESS: Envelope['freshness'] = { mode: 'snapshot', status: 'as_of_snapshot' }

type ConfigFacts = { name: string; reads: number; readers: number; defined: number; undefined_in_repository: boolean; unread: boolean }
/**
 * Each configuration key's reads and definitions (#883). The host reads a section's keys through the section, and a key is defined by the file that defines
 * it or any key below it, so a read counts for the keys below the one it names and a definition for the keys above: `GetSection("Payments")` reads
 * `Payments:ApiKey`, and `Payments:ApiKey` defines `Payments`. Names compare without case, as the host's do. Where the snapshot has no definitions at
 * all (no appsettings file, no variable of the form `A__B` for a key the code reads), nothing is said to be undefined.
 */
function configFacts(db: Database.Database): Map<string, ConfigFacts> {
  const keys = db.prepare("select id, qualified_name as name from symbol where kind = 'config_key' order by qualified_name, id").all() as Array<{ id: string; name: string }>
  if (!keys.length) return new Map()
  const counts = (type: string) => new Map((db.prepare("select target_id as id, count(*) as n, count(distinct source_id) as r from assertion where type = ? and target_id in (select id from symbol where kind = 'config_key') group by target_id").all(type) as Array<{ id: string; n: number; r: number }>).map((c) => [c.id, c]))
  const read = counts('reads_config'), defs = counts('defines_config')
  const anyDefs = !!db.prepare("select 1 from assertion where type = 'defines_config' limit 1").get()
  const prefixes = (name: string) => { const parts = name.toLowerCase().split(':'); return parts.map((_, i) => parts.slice(0, i + 1).join(':')) }
  const readsAt = new Map<string, { n: number; r: number }>(), definedAt = new Map<string, number>()
  for (const k of keys) {
    const r = read.get(k.id), d = defs.get(k.id)
    if (r) { const at = readsAt.get(k.name.toLowerCase()) ?? { n: 0, r: 0 }; readsAt.set(k.name.toLowerCase(), { n: at.n + r.n, r: at.r + r.r }) }
    if (d) for (const p of prefixes(k.name)) definedAt.set(p, (definedAt.get(p) ?? 0) + d.n)
  }
  return new Map(keys.map((k) => {
    const above = prefixes(k.name).map((p) => readsAt.get(p)), reads = above.reduce((n, a) => n + (a?.n ?? 0), 0), readers = above.reduce((n, a) => n + (a?.r ?? 0), 0)
    const defined = definedAt.get(k.name.toLowerCase()) ?? 0
    return [k.id, { name: k.name, reads, readers, defined, undefined_in_repository: anyDefs && defined === 0, unread: reads === 0 }]
  }))
}

/** What an adapter read of a library member's declarations (#885): the stored JSON as the answer carries it. */
function externalDeclarations(stored: string | null): { declarations?: Array<{ signature: string; doc?: string }>; declaration_count?: number } {
  if (!stored) return {}
  const { declarations, count } = JSON.parse(stored) as { declarations: Array<{ signature: string; doc?: string }>; count?: number }
  return { declarations, ...(count ? { declaration_count: count } : {}) }
}

type EnvFacts = { reads: number; readers: number; defined: number; undefined_in_repository: boolean; unread: boolean }
/** Each environment variable's literal reads, the distinct symbols reading it, and the places the repository defines it (FR2264). */
function envFacts(db: Database.Database, ids?: string[]): Map<string, EnvFacts> {
  const rows = db.prepare(`select s.id, (select count(*) from assertion a where a.target_id = s.id and a.type = 'reads_env') as reads, (select count(distinct a.source_id) from assertion a where a.target_id = s.id and a.type = 'reads_env') as readers,
    (select count(*) from assertion a where a.target_id = s.id and a.type = 'defines_env') as defined from symbol s where s.kind = 'env_var'${ids ? ` and s.id in (${ids.map(() => '?').join(',')})` : ''}`).all(...(ids ?? [])) as Array<{ id: string; reads: number; readers: number; defined: number }>
  return new Map(rows.map(({ id, ...r }) => [id, { ...r, undefined_in_repository: r.defined === 0, unread: r.reads === 0 }]))
}
const envTags = (f: EnvFacts) => [`readers=${f.readers}`, `defined=${f.defined}`, ...(f.undefined_in_repository ? ['undefined_in_repository'] : []), ...(f.unread ? ['unread'] : [])]

/** Doc mentions by resolution: one target, or several candidates (FR820). */
const mentionCounts = (db: Database.Database): { resolved: number; ambiguous: number } => {
  const c = { resolved: 0, ambiguous: 0 }
  for (const r of db.prepare("select resolution, count(*) as n from assertion where type = 'mentions' group by resolution").all() as Array<{ resolution: 'resolved' | 'ambiguous'; n: number }>) c[r.resolution] = r.n
  return c
}

/**
 * Strict freshness: the snapshot answers only if the working tree, read now, is exactly what it was built from. Otherwise an index
 * job starts (or the open one is reused) and the call is refused with the changed files, so no answer passes for current when it is not.
 */
/** Whether the working tree, read now, is exactly what a snapshot was built from, and if not which files changed. Reads files; starts nothing. */
/** repositoryId: the catalog's, which for an imported snapshot is not the one its sealed meta names (FR1083). */
export function treeFreshness(db: Database.Database, dataDir: string, root: string, repositoryId = (db.prepare("select value from meta where key = 'repository_id'").get() as { value: string }).value): { current: boolean; changed: ReturnType<typeof changes> } {
  const tree = workingTree(root, registryFor(dataDir, repositoryId))
  const identity = JSON.parse((db.prepare("select value from meta where key = 'identity'").get() as { value: string }).value) as { manifest_hash: string }
  if (tree.manifest === identity.manifest_hash) return { current: true, changed: [] }
  const captured = new Map((db.prepare("select path, content_hash from file where disposition in ('indexed', 'failed')").all() as Array<{ path: string; content_hash: string | null }>).map((f) => [f.path, f.content_hash]))
  // The docs whose text the snapshot kept for their mentions (FR826) are files the tree is compared on too.
  const docs = db.prepare("select value from meta where key = 'doc_links'").get() as { value: string } | undefined
  for (const [p, h] of Object.entries(docs ? (JSON.parse(docs.value) as { docs: Record<string, string> }).docs : {})) captured.set(p, h)
  // So are the files that define environment variables, by the copy of their names the snapshot kept (FR2263).
  const env = db.prepare("select value from meta where key = 'env_vars'").get() as { value: string } | undefined
  for (const [p, h] of Object.entries(env ? (JSON.parse(env.value) as { files: Record<string, string> }).files : {})) { if (!captured.has(p)) captured.set(p, h) }
  return { current: false, changed: changes(captured, tree.hashes) }
}

function strictFreshness(ctx: Ctx, root: string): Envelope['freshness'] {
  const { current, changed } = treeFreshness(ctx.db, ctx.dataDir, root, ctx.repo.id)
  if (current) {
    return { mode: 'strict', status: 'current', checked_at: new Date().toISOString(), boundary: 'Repository files as discovered now; packages and other external inputs as recorded when the snapshot was built.' }
  }
  const stale = `the working tree differs from snapshot ${ctx.snapshot.id} (${changed.length || 'its file inventory'} changed)`
  const found = { detail: 'working_tree_changed', snapshot_id: ctx.snapshot.id, changed_count: changed.length, changed: changed.slice(0, 20) }
  // Another process, such as a watcher, is indexing: a job started now could only fail on its lease, so the refusal names that index.
  const holder = ctx.catalog.leaseHolder(ctx.repo.id)
  if (holder && holder.owner !== LEASE_OWNER) {
    throw new ProofmeshError('STALE_INPUT', `${stale}; the index already running in ${holder.owner} will publish a current snapshot`, { ...found, indexing_by: holder.owner })
  }
  const job = (IMPL.request_index(ctx, {}).data as { job: { id: string } }).job
  throw new ProofmeshError('STALE_INPUT', `${stale}; index job ${job.id} will publish a current snapshot`, { ...found, job_id: job.id })
}

function envelope(ctx: Ctx, tool: ToolName, requested: Limits | undefined, r: Partial, clampNotes: string[], freshness: Envelope['freshness']): Answer {
  const { db } = ctx
  // The cut shortens lists of the answer, which a tool may have taken from a cached object: work on a copy (FR365).
  r.data = structuredClone(r.data)
  addKeys(db, tool, r.data)
  const stop = new Set(r.stop_reasons ?? [])
  if (Date.now() - ctx.started > ctx.limits.timeout_ms) stop.add('timeout')
  let cut = r.more ?? false
  const keys = typeof r.shrink === 'string' ? [r.shrink] : (r.shrink ?? [])
  const listAt = (key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], r.data) as unknown[] | undefined
  const summary = snapshotSummary(db, ctx.snapshot.id)

  let unresolved: Envelope['unresolved']
  if (r.unresolved) {
    const items = r.unresolved.items
    unresolved = { count: r.unresolved.count ?? items.length, scope: 'query', sample: [], by_reason: r.unresolved.by_reason ? { ...r.unresolved.by_reason } : {} }
    for (const b of items.filter((b) => UNRESOLVED_REASONS.has(b.reason))) {
      if (unresolved.sample.length < 20) unresolved.sample.push({ assertion_id: b.assertion_id, reason: b.reason as Envelope['unresolved']['sample'][number]['reason'], file: b.path, line: b.line })
      if (!r.unresolved.by_reason) unresolved.by_reason[b.reason] = (unresolved.by_reason[b.reason] ?? 0) + 1
    }
  } else {
    // Snapshot scope: the counts and reasons, not a sample of sites from files the query never touched; compact keeps the count.
    unresolved = { count: summary.unresolved.count, scope: 'snapshot', sample: [], by_reason: ctx.compact ? {} : summary.unresolved.by_reason }
  }
  const missing = summary.missing_inputs
  const blamed = summary.unresolved.by_reason.dependency_missing ?? 0
  const git = JSON.parse((db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string; ref?: string; behind_remote?: number | null; behind_ref?: string | null; fetched_at?: string | null }
  // Standing limitations hold for every answer from the snapshot; a compact envelope leaves them to the first answer.
  const standing = [
    referencesNote(summary.capabilities.references),
    // A detached head has no branch of its own to be behind, and every count is only as fresh as the last fetch.
    git.ref === 'detached' || (git.behind_remote != null && git.fetched_at && Date.now() - Date.parse(git.fetched_at) > 86_400_000)
      ? `The snapshot is of ${git.ref === 'detached' ? 'a detached head' : `branch ${git.ref}`}; behind_remote counts the commits of ${git.behind_ref ?? 'no remote branch'} it lacks, as of the last fetch${git.fetched_at ? ` at ${git.fetched_at}` : ''}, without fetching, so it can understate how stale it is.`
      : null,
    summary.partial_symbols.count ? `${summary.partial_symbols.count} indexed file${summary.partial_symbols.count === 1 ? ' lists' : 's list'} symbols only in part: conditional code no define enables was not read (C# \`#if\` regions no project's DefineConstants sets), so a member declared there is missing, not absent: ${summary.partial_symbols.paths.join(', ')}${summary.partial_symbols.count > summary.partial_symbols.paths.length ? `, and ${summary.partial_symbols.count - summary.partial_symbols.paths.length} more` : ''}.` : null,
    missing.length ? `${missing.length} external input${missing.length === 1 ? ' was' : 's were'} missing when this snapshot was built; ${blamed} unresolved site${blamed === 1 ? ' is' : 's are'} blamed on them as dependency_missing, and workspace_status counts them by package.` : null,
  ].filter((x): x is string => !!x)
  // A snapshot published with files missing says so in every answer, compact and lean included (FR343).
  const partialNote = partialLimitations(db, ctx.snapshot.id)
  // A scoped snapshot says what it left out in every answer, compact and lean included, so "none" is never read as covering it (#886).
  const scope = snapshotScope(db)
  const scopeNote = scope ? [scopeLimitation(scope)] : []
  // An imported snapshot says so in every answer, compact and lean included, with its origin and the files that were stale on import (FR1084).
  const imported = ctx.catalog.imported(ctx.snapshot.id)
  const importNote = imported ? [importedLimitation(ctx.snapshot.id, imported)] : []
  const editNote = ctx.edit ? [`Unsaved edit revision ${ctx.edit.revision} of ${ctx.edit.base_snapshot_id}. Scope: captured TypeScript and JavaScript project sources and configuration; installed packages and other language tiers are outside this view.`] : []
  // Text the snapshot captured with a credential overwritten says so, in any answer that carries it (FR9403).
  const rules = [...new Set([...JSON.stringify(r.data ?? null).matchAll(/\[redacted(?::([a-z-]+))?\]/g)].map((m) => m[1] ?? 'a span too short to name its rule'))]
  const redactedNote = rules.length ? [`Source text in this answer has credential-shaped spans replaced, byte for byte, by [redacted:<rule>] and * (${rules.join(', ')}): the snapshot captured the redacted copy, so ranges, lines and hashes are those of that copy, and the value itself is in no answer.`] : []
  const limitations = [...editNote, ...importNote, ...partialNote, ...scopeNote, ...clampNotes, ...(r.limitations ?? []), ...redactedNote, ...(ctx.compact ? [] : standing)]
  const order = ['max_rows', 'max_depth', 'max_bytes', 'timeout'] as const
  const env: Envelope = {
    schema_version: ENVELOPE_VERSION,
    query_id: queryId(),
    tool,
    ...(ctx.edit ? { edit: ctx.edit } : {}),
    snapshot: { id: ctx.snapshot.id, repository_id: ctx.edit?.repository_id ?? ctx.snapshot.repository_id, analysis_mode: ctx.snapshot.analysis_mode, published_at: ctx.snapshot.published_at!, commit: git.commit ?? null, ref: git.ref ?? null, behind_remote: git.behind_remote ?? null, behind_ref: git.behind_ref ?? null, fetched_at: git.fetched_at ?? null, ...(imported ? { imported: { origin: imported.origin, imported_at: imported.imported_at, stale_count: imported.stale.length } } : {}) },
    freshness,
    // Compact: coverage, like the standing limitations, came with the first answer from this snapshot.
    coverage: ctx.compact ? null : { inventory_complete: true, files_discovered: summary.files_discovered, dispositions: summary.dispositions, capabilities: summary.capabilities },
    data: r.data,
    evidence_ids: r.evidence_ids ?? [],
    unresolved,
    completion: { truncated: false, stop_reasons: [], timed_out: false, next_cursor: null },
    limits: { requested: ctx.compact ? {} : requested ?? {}, applied: ctx.limits },
    limitations,
    ...(ctx.compact ? { envelope: 'compact' as const } : {}),
  }
  // Lean: the header says current or stale, and a stale answer names the snapshot that replaced it (FR095).
  const current = ctx.lean ? ctx.catalog.currentSnapshot(ctx.repo.id)?.id : undefined
  if (ctx.lean && current !== ctx.snapshot.id) limitations.push(`Snapshot ${ctx.snapshot.id} is older than the repository's current snapshot ${current ?? '(none)'}.`)
  if (ctx.lean && !r.lean) throw new ProofmeshError('INTERNAL_ERROR', `${tool} has no lean rows`)
  // The byte budget is the whole answer's, measured on the answer as it will be sent: with its truncation note or cursor line,
  // `truncated`, `stop_reasons` and every other field the cut adds. `finish` builds that answer from the current state.
  const finish = (): Answer => {
    // A page continues only from a whole, ordered prefix: never after a timeout, and never from an empty page, unless the
    // tool computed the continuation itself from whole units.
    const shown = keys.length ? listsAt(r.paged ?? keys[0]!).reduce((n, l) => n + l.length, 0) : 0
    const next_cursor = PAGED.has(tool) && (r.next_offset != null || (r.next_offset === undefined && cut && shown > 0 && !stop.has('timeout')))
      ? sealCursor(ctx.dataDir, { tool, repo: ctx.snapshot.repository_id, snap: ctx.snapshot.id, query: ctx.page.query, offset: r.next_offset ?? ctx.page.offset + shown })
      : null
    // A lean answer's last line carries the cursor, in place of the note pointing at completion.next_cursor.
    const notes = stop.size && !(ctx.lean && next_cursor) ? [...limitations, next_cursor ? CONTINUED : PAGED.has(tool) ? NARROW : TRUNCATED] : limitations
    const done: Envelope = { ...env, limitations: notes, completion: { truncated: stop.size > 0, stop_reasons: order.filter((o) => stop.has(o)), timed_out: stop.has('timeout'), next_cursor, ...(r.total === undefined ? {} : { total: r.total }) } }
    return ctx.lean ? { ...done, envelope: 'lean', text: leanText(r.header ? `${tool} · ${r.header}` : tool, ctx.snapshot.id, current === ctx.snapshot.id, r.lean!(r.data), notes, next_cursor, !!imported) } : done
  }
  const size = (a: Answer) => Buffer.byteLength(ctx.lean ? a.text! : JSON.stringify(a))
  // A key `a[].b` is the list b of every item of a, shortened from the last item's: a nested list the answer holds per table or per row.
  const listsAt = (key: string): unknown[][] => {
    const [head, tail] = key.split('[].')
    if (tail === undefined) return [listAt(key) ?? []]
    return (listAt(head!) ?? []).flatMap((item) => { const l = tail.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], item); return Array.isArray(l) ? [l] : [] })
  }
  let out = finish()
  for (const [i, key] of keys.entries()) {
    const floor = i === keys.length - 1 ? (r.keep ?? 0) : 0
    for (;;) {
      const lists = listsAt(key), total = lists.reduce((n, l) => n + l.length, 0)
      if (total <= floor || size(out) <= ctx.limits.max_bytes) break
      lists.filter((l) => l.length).at(-1)!.pop()
      r.prune?.(r.data); stop.add('max_bytes'); cut = true
      out = finish()
    }
  }
  // An envelope that alone overflows the byte budget is compacted rather than sent over it.
  if (!ctx.compact && size(out) > ctx.limits.max_bytes) {
    for (const note of standing) limitations.splice(limitations.indexOf(note), 1)
    limitations.push(`Envelope compacted to fit max_bytes ${ctx.limits.max_bytes}.`)
    env.unresolved.by_reason = env.unresolved.scope === 'snapshot' ? {} : env.unresolved.by_reason
    env.limits.requested = {}
    env.coverage = null
    env.envelope = 'compact'
    out = finish()
  }
  // No answer leaves over the budget: one that cannot hold even its envelope and note is refused.
  if (size(out) > ctx.limits.max_bytes) throw new ProofmeshError('INVALID_ARGUMENT', `max_bytes ${ctx.limits.max_bytes} is too small for a ${tool} answer; its envelope alone takes ${size(out)} bytes`, { detail: 'max_bytes_too_small', max_bytes: ctx.limits.max_bytes, needed: size(out) })
  return out
}

const CYCLE_EDGES_NOTED = 10
const PROPERTY_READS_NOTE = 'observed property reads come from an instrumented run a person imported; a property absent from them was not seen read in that window, which is not evidence that nothing reads it.'
const propertyReadRow = (r: PropertyRead, propertyOf: Database.Statement) => ({
  source: r.source, window: { from: r.window_from, to: r.window_to }, endpoint: r.endpoint, entity: r.entity, declaring_type: r.declaring_type, property: r.property, read_kind: r.read_kind, reads: r.reads, calls: r.calls,
  callers: r.callers ? (JSON.parse(r.callers) as string[]) : [], symbol_id: (propertyOf.get(`${r.declaring_type ?? r.entity}.${r.property}`) as { id: string } | undefined)?.id ?? (propertyOf.get(`${r.entity}.${r.property}`) as { id: string } | undefined)?.id ?? null,
})

type SymbolRow = { id: string; kind: string; name: string; qualified_name: string; path: string; start_line: number; end_line: number; signature: string | null; evidence_id: string }
// Decode each verified notebook once within this tool call. Historical or third-party evidence can lack a cell.
function notebookLocations(ctx: Ctx) {
  const parsed = new Map<string, NotebookCell[]>()
  function locate(hash: string, start: number, end: number, verifiedContent?: Buffer) {
    if (!parsed.has(hash)) {
      const content = verifiedContent ?? ctx.store.verify(hash).content
      let cells: NotebookCell[] = []
      if (content) {
        try { cells = readNotebook(content.toString('utf8')) } catch { /* An older adapter may have indexed this as plain text. */ }
      }
      parsed.set(hash, cells)
    }
    return parsed.get(hash)!.find(cell => cell.whole.start_byte <= start && end <= cell.whole.end_byte)?.locate(start, end)
  }
  function forSymbol(s: SymbolRow) {
    if (!s.path.toLowerCase().endsWith('.ipynb')) return {}
    const e = ctx.db.prepare('select object_hash, start_byte, end_byte from evidence where id = ?').get(s.evidence_id) as { object_hash: string; start_byte: number; end_byte: number }
    const cell = locate(e.object_hash, e.start_byte, e.end_byte)
    return cell ? { notebook_cell: cell.address } : {}
  }
  return { locate, forSymbol }
}
/** Each file's counted functions: the lines of those no other counted one encloses, summed, and the largest cyclomatic (FR2303). */
function fileMetrics(db: Database.Database): Map<string, { lines: number; max_cyclomatic: number }> {
  if (!hasMetrics(db)) return new Map()
  const rows = db.prepare(`select f.path, sum(case when exists (select 1 from symbol t where t.file_id = s.file_id and t.id <> s.id and t.lines is not null
      and t.start_byte <= s.start_byte and t.end_byte >= s.end_byte and (t.start_byte < s.start_byte or t.end_byte > s.end_byte)) then 0 else s.lines end) as lines, max(s.cyclomatic) as max_cyclomatic
    from symbol s join file f on f.id = s.file_id where s.lines is not null group by f.path`).all() as Array<{ path: string; lines: number; max_cyclomatic: number }>
  return new Map(rows.map(({ path, ...m }) => [path, m]))
}
/** Most locations one get_symbols_at call answers (FR119). */
const MAX_LOCATIONS = 100
// Files over max_file_bytes are never read; those an adapter shared with `path` reads could hold edges to it (#1032, #1041).
function excludedForSize(db: Database.Database, path: string): number {
  const owner = (p: string) => BUILT_IN_REGISTRY.owner(p.slice(p.lastIndexOf('.')))?.id
  const mine = owner(path)
  return mine ? (db.prepare("select path from file where disposition_detail glob 'max_file_bytes:*'").all() as Array<{ path: string }>).filter((f) => owner(f.path) === mine).length : 0
}

/** What to say of a file with no symbols that is in the census but skipped for size: it was not read, so it holds none to find (#1263). */
function excludedFile(db: Database.Database, path: string): string | undefined {
  const cap = (db.prepare("select disposition_detail as d from file where path = ? and disposition_detail glob 'max_file_bytes:*'").get(path) as { d: string } | undefined)?.d.slice('max_file_bytes:'.length)
  return cap ? ` (that file is over the size cap of ${cap} bytes and was excluded from the index, not read)` : undefined
}

const SYMBOL_SQL = 'select s.id, s.kind, s.name, s.qualified_name, f.path, s.start_line, s.end_line, s.signature, s.evidence_id from symbol s join file f on f.id = s.file_id'
const publicSymbol = ({ evidence_id: _e, ...s }: SymbolRow) => s
const TEST_RECOGNISED = 'by file convention and project naming, and by the roles an adapter gave each symbol (a test entry point, or code in a test-only scope)'
const TEST_FILTER_NOTE = `Test code was left out, recognised ${TEST_RECOGNISED}.`
const METRICS_BEFORE = 'This snapshot was sealed before metrics existed (format 0.18), so every metric is not_available and nothing is ranked by one; index again to count them.'
/** The roles an adapter gave each symbol, where the snapshot holds them; a symbol with none has no roles field. */
function withRoles<T extends { id: string }>(db: Database.Database, symbols: T[]): Array<T & { roles?: string[] }> {
  if (!symbols.length || !hasRoles(db)) return symbols
  const stored = new Map((db.prepare(`select id, roles from symbol where id in (${symbols.map(() => '?').join(',')}) and roles is not null`).all(...symbols.map((s) => s.id)) as Array<{ id: string; roles: string }>).map((r) => [r.id, parseRoles(r.roles)!]))
  return symbols.map((s) => (stored.has(s.id) ? { ...s, roles: stored.get(s.id)! } : s))
}
/** The symbols a deprecation marker names (FR2343), read once per open snapshot; a row that ends at one says so (FR2344). */
const deprecatedIds = (db: Database.Database): Set<string> => perSnapshot(db, 'deprecated', () => new Set(hasRoles(db) ? (db.prepare(`select id from symbol where roles like '%"deprecated"%'`).all() as Array<{ id: string }>).map((r) => r.id) : []))
const deprecatedTag = (db: Database.Database, id: string | null | undefined) => (id && deprecatedIds(db).has(id) ? { deprecated: true as const } : {})
const hasDetail = (db: Database.Database) => !!db.prepare("select 1 from pragma_table_info('symbol') where name = 'detail'").get()
/** Each symbol's documentation summary (FR2342), where it has one; a snapshot sealed before format 0.11 holds none. */
function summaries(db: Database.Database, ids: string[]): Map<string, string> {
  if (!ids.length || !hasDetail(db)) return new Map()
  return new Map((db.prepare(`select id, json_extract(detail, '$.doc.summary') as summary from symbol where id in (${ids.map(() => '?').join(',')}) and json_extract(detail, '$.doc.summary') is not null`).all(...ids) as Array<{ id: string; summary: string }>).map((r) => [r.id, r.summary]))
}
/** The template actions each Helm workload or Service is written under (FR10002), where it is written under any. */
function conditionals(db: Database.Database, ids: string[]): Map<string, string> {
  if (!ids.length || !hasDetail(db)) return new Map()
  return new Map((db.prepare(`select id, json_extract(detail, '$.conditional') as c from symbol where id in (${ids.map(() => '?').join(',')}) and json_extract(detail, '$.conditional') is not null`).all(...ids) as Array<{ id: string; c: string }>).map((r) => [r.id, r.c]))
}
/** A symbol as a lean row: at its declaration, with its kind, and its id when asked (FR096, FR100). */
type CellAddress = ReturnType<NotebookCell['locate']>['address']
const cellLabel = (cell?: CellAddress) => cell ? [`cell=${cell.id ?? cell.ordinal}`, `cell_line=${cell.start_line}`, ...(cell.reason ? [cell.reason] : [])] : []
/** A symbol's documentation in a lean row: its lines when they were asked for, else its summary (FR2341). */
const docTag = (doc?: { summary?: string; lines?: string[] }) => (doc?.lines ? [`doc=${quote(doc.lines.join('\n'))}`] : doc?.summary ? [`doc=${quote(doc.summary)}`] : [])
const symbolRow = (s: Pick<SymbolRow, 'id' | 'kind' | 'name' | 'qualified_name' | 'path' | 'start_line'> & { notebook_cell?: CellAddress }, ids = false) =>
  leanRow(leanName(s), s.path, s.start_line, [s.kind, ...cellLabel(s.notebook_cell), ...(ids ? [`id=${s.id}`] : [])])

/** Whether a symbol's lean name ends in the dotted `name`, at a dot: C# lean names are fully qualified, and `Type.Member` or `Namespace.Type.Member` names the same member (FR3221). */
const endsWithName = (s: SymbolRow, name: string) => name.includes('.') && leanName(s).endsWith(`.${name}`)

/** The one type a name names whose symbol sits at another file, when this file holds members of it: a part of a partial C# type, which is one symbol located at the part with its header (#708). */
function partialTypeWithPart(db: Database.Database, inFile: SymbolRow[], name: string): string | undefined {
  const types = (db.prepare(`${SYMBOL_SQL} where s.name = ? and s.kind in ('class', 'struct', 'interface')`).all(name.slice(name.lastIndexOf('.') + 1)) as SymbolRow[])
    .filter((t) => (!name.includes('.') || leanName(t) === name || endsWithName(t, name)) && inFile.some((m) => m.qualified_name.startsWith(`${t.qualified_name}.`)))
  return types.length === 1 ? types[0]!.id : undefined
}

/** The one type among symbols that share a name when the rest are its own constructors or the job it declares (a hosted service): a type-level question takes the type, and the constructor is named `Type.Type` (#792, #827). */
const typeWithItsConstructors = (hits: SymbolRow[]): SymbolRow | undefined => {
  const type = hits.find((s) => s.kind !== 'constructor' && s.kind !== 'job')
  return type && hits.every((s) => s === type || (s.kind === 'constructor' && s.qualified_name.startsWith(`${type.qualified_name}.`)) || (s.kind === 'job' && s.qualified_name === type.qualified_name)) ? type : undefined
}

/** The type among a same-named variable and one type-like declaration: TypeScript declaration merging, as `const IFoo = createDecorator<IFoo>()` beside `interface IFoo` (#1098). */
const variableAndType = (hits: SymbolRow[]): SymbolRow | undefined => {
  const types = hits.filter((s) => ['class', 'interface', 'type_alias', 'enum'].includes(s.kind))
  return hits.length === 2 && types.length === 1 && hits.some((s) => s.kind === 'variable') ? types[0] : undefined
}

/** The symbol a `{ name, path }` names: its lean name, else its plain name, else the dotted tail of its lean name, unique in that file (FR100, FR3221). */
function symbolNamed(db: Database.Database, named: { name: string; path: string }): string {
  const inFile = db.prepare(`${SYMBOL_SQL} where f.path = ? order by s.start_line, s.start_byte, s.qualified_name, s.kind, s.id`).all(named.path) as SymbolRow[]
  const exact = inFile.filter((s) => leanName(s) === named.name)
  const part = exact.length || (!named.name.includes('.') && inFile.some((s) => s.name === named.name)) ? undefined : partialTypeWithPart(db, inFile, named.name)
  if (part) return part
  const hits = exact.length ? exact : inFile.some((s) => s.name === named.name) ? inFile.filter((s) => s.name === named.name) : inFile.filter((s) => endsWithName(s, named.name))
  if (hits.length === 1) return hits[0]!.id
  const type = typeWithItsConstructors(hits) ?? variableAndType(hits)
  if (type) return type.id
  // A method inside an exported object literal is no symbol of its own; name its owner (#1272).
  const owner = named.name.includes('.') ? inFile.find((s) => s.kind === 'variable' && s.name === named.name.split('.')[0]) : undefined
  if (!hits.length) throw new ProofmeshError('NOT_FOUND', `no symbol named ${named.name} in ${named.path}${inFile.length ? owner ? `; ${named.name.split('.').slice(1).join('.')} is declared inside ${owner.name}, and a method of an object literal is no symbol of its own: trace from ${owner.name}` : '' : excludedFile(db, named.path) ?? ' (no symbols in that file)'}`)
  const candidates = hits.map((s) => symbolRow(s, true))
  throw new ProofmeshError('INVALID_ARGUMENT', `${named.name} names ${hits.length} symbols in ${named.path}; pass one by id:\n${candidates.join('\n')}`, { detail: 'ambiguous_name', candidates })
}

/** Source text in a lean row, control and bidirectional characters escaped, so the code cannot reorder or hide what the row shows. */
const visible = (t: string) => t.replace(/[\u0000-\u001f\u007f-\u009f\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
/** The one symbol a name names in the whole snapshot: its lean name (`DataSource.initialize`), else its plain name. */
function symbolByName(db: Database.Database, name: string): string {
  const rows = db.prepare(`${SYMBOL_SQL} where s.name = ? and s.kind <> 'module' order by f.path, s.start_line, s.id`).all(name.slice(name.lastIndexOf('.') + 1)) as SymbolRow[]
  const exact = rows.filter((s) => leanName(s) === name)
  const hits = exact.length ? exact : rows.some((s) => s.name === name) ? rows.filter((s) => s.name === name) : rows.filter((s) => endsWithName(s, name))
  if (hits.length === 1) return hits[0]!.id
  const type = typeWithItsConstructors(hits)
  if (type) return type.id
  if (!hits.length) throw new ProofmeshError('NOT_FOUND', `no symbol named ${name} in this snapshot`)
  const candidates = hits.slice(0, 10).map((s) => symbolRow(s, true))
  throw new ProofmeshError('INVALID_ARGUMENT', `${name} names ${hits.length} symbols; pass one by id or as { name, path }:\n${candidates.join('\n')}`, { detail: 'ambiguous_name', candidates })
}

/** The input with every `{ name, path }` given in place of a symbol id replaced by that id. */
function withNamedIds(db: Database.Database, tool: string, input: Record<string, unknown>): Record<string, unknown> {
  const id = (v: unknown) => (v !== null && typeof v === 'object' ? symbolNamed(db, v as { name: string; path: string }) : v)
  const out = { ...input }
  // A `key` is a stable_key, the same in every tier (FR149): it stands in for the id the tool takes.
  const ids: Record<string, [string, string]> = { find_clusters: ['key', 'subject_id'], find_duplicates: ['key', 'subject_id'], get_symbol: ['key', 'symbol_id'], get_memory: ['key', 'symbol_id'], get_relationships: ['key', 'subject_id'], analyze_impact: ['key', 'subject_ids'], find_tests: ['key', 'subject_ids'], plan_rename: ['key', 'subject_id'], plan_move: ['key', 'subject_id'], get_symbol_card: ['key', 'symbol_id'], get_history: ['key', 'subject_id'] }
  const keyed = (name: string, into: string) => {
    if (!(name in out)) return
    // A key is one way to name the subject: with an id or a path as well, the call does not say which it means.
    const others = name === 'source_key' ? ['source_id', 'source_path'] : name === 'target_key' ? ['target_id', 'target_path'] : [into, 'path', 'paths']
    const given = others.filter((o) => input[o] !== undefined)
    if (given.length) throw new ProofmeshError('INVALID_ARGUMENT', `give one of ${name}, ${others.join(' or ')}: got ${name} and ${given.join(', ')}`)
    const key = String(out[name])
    delete out[name]
    const rows = db.prepare('select id from symbol where stable_key = ?').all(key) as Array<{ id: string }>
    if (!rows.length) throw new ProofmeshError('NOT_FOUND', `no symbol has the key ${key} in this snapshot`)
    // A snapshot sealed before keys were unique may hold two; it answers none by guessing.
    if (rows.length > 1) throw new ProofmeshError('INVALID_ARGUMENT', `the key ${key} names ${rows.length} symbols in this snapshot, which was sealed before keys were unique; index again`, { detail: 'ambiguous_key' })
    out[into] = into === 'subject_ids' ? [rows[0]!.id] : rows[0]!.id
  }
  if (ids[tool]) keyed(...ids[tool]!)
  if (tool === 'trace_paths') { keyed('source_key', 'source_id'); keyed('target_key', 'target_id') }
  for (const k of ['subject_id', 'source_id', 'target_id', 'symbol_id']) if (k in out) out[k] = id(out[k])
  if (Array.isArray(out.subject_ids)) out.subject_ids = out.subject_ids.map(id)
  // A claim keeps a symbol as kind:qualified name, which resolves in any snapshot, not as an id of this one.
  const claim = out.claim as { proposition?: Record<string, unknown> } | undefined
  if (claim?.proposition) {
    const ref = (v: unknown) => {
      if (v === null || typeof v !== 'object') return v
      const s = db.prepare('select kind, qualified_name from symbol where id = ?').get(id(v)) as { kind: string; qualified_name: string }
      return `${s.kind}:${s.qualified_name}`
    }
    out.claim = { ...claim, proposition: { ...claim.proposition, ...('source' in claim.proposition ? { source: ref(claim.proposition.source) } : {}), target: ref(claim.proposition.target) } }
  }
  return out
}

/** Each recorded symbol id as this snapshot's id, by its stable key where it belongs to another snapshot (#50); absent when this one has none. */
function idsHere(ctx: Ctx, entries: Array<{ symbol_id?: string; snapshot_id: string }>): Map<string, string> {
  const out = new Map<string, string>(), byKey = ctx.db.prepare('select id from symbol where stable_key = ?')
  const bySnapshot = new Map<string, typeof entries>()
  for (const e of entries) if (e.symbol_id) bySnapshot.set(e.snapshot_id, [...(bySnapshot.get(e.snapshot_id) ?? []), e])
  for (const [snap, list] of bySnapshot) {
    if (snap === ctx.snapshot.id) { for (const e of list) out.set(`${snap} ${e.symbol_id}`, e.symbol_id!); continue }
    const row = ctx.catalog.snapshot(snap)
    // A retired or deleted snapshot cannot be read: its symbols stay unmatched.
    if (!row || row.state !== 'published') continue
    const db = openSnapshot(ctx.catalog, row)
    try {
      const keyOf = db.prepare('select stable_key from symbol where id = ?')
      for (const e of list) {
        const key = (keyOf.get(e.symbol_id) as { stable_key: string | null } | undefined)?.stable_key
        const id = key ? (byKey.get(key) as { id: string } | undefined)?.id : undefined
        if (id) out.set(`${snap} ${e.symbol_id}`, id)
      }
    } finally {
      db.close()
    }
  }
  return out
}

function siteOf(db: Database.Database, assertionId: string): { path: string; start_line: number; end_line: number; evidence: string[] } {
  const rows = db.prepare('select e.id, f.path, e.start_line, e.end_line from assertion_evidence ae join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where ae.assertion_id = ? order by f.path, e.start_byte').all(assertionId) as Array<{ id: string; path: string; start_line: number; end_line: number }>
  const first = rows[0]!
  return { path: first.path, start_line: first.start_line, end_line: first.end_line, evidence: rows.map((r) => r.id) }
}

/**
 * Each dependent at the site of the edge that first reached it, or at its declaration when dispatch reached it (FR097, FR860): the
 * row's line in its own file and the relationship, and `site` when that edge is recorded in another file (a registration, say).
 */
const impactRows = (ctx: Ctx, dependents: Array<Impact['dependents'][number] & { repository?: WorkspaceDependent['repository'] }>, reached: Impact['reached_by']) => dependents.map((x) => {
  // A dependent in another repository already holds its line, relationship and site, read from its own snapshot.
  if (x.repository) return x as WorkspaceDependent
  const via = reached.get(x.id), site = via ? siteOf(ctx.db, via) : null
  // A file has no declaration line of its own: where its edge was recorded is its row, wherever that file is.
  const line = site && (site.path === x.path || x.kind === 'file') ? site.start_line : (ctx.db.prepare('select start_line from symbol where id = ?').get(x.id) as { start_line: number } | undefined)?.start_line ?? 1
  const relationship = via ? (ctx.db.prepare('select type from assertion where id = ?').get(via) as { type: string }).type : 'dispatch'
  return { ...x, line, relationship, ...(site && site.path !== x.path ? { site: { path: site.path, start_line: site.start_line } } : {}), ...deprecatedTag(ctx.db, x.id) }
})

type Boundaries = { items: Boundary[]; count: number; by_reason: Record<string, number> }
/** The symbol whose implementers an answer about this one may miss: a method of an interface stands for the interface (#994), anything else for itself. */
// shortcut: only interface members, not abstract or virtual members of a class; extend it if an unbound subclass of one is reported missing.
function interfaceOf(db: Database.Database, id: string): string {
  const m = db.prepare("select kind, qualified_name from symbol where id = ?").get(id) as { kind: string; qualified_name: string } | undefined
  if (m?.kind !== 'method' || !m.qualified_name.includes('.')) return id
  const parent = db.prepare("select id from symbol where kind = 'interface' and qualified_name = ?").get(m.qualified_name.slice(0, m.qualified_name.lastIndexOf('.'))) as { id: string } | undefined
  return parent?.id ?? id
}

const NO_BOUNDARIES: Boundaries & { name_matched: number } = { items: [], count: 0, by_reason: {}, name_matched: 0 }

/** The parameters a signature lists, counting only top-level commas, so `Map<string, int> m` is one; null without a parameter list. */
export function parameterCount(signature: string | null): number | null {
  const close = signature?.lastIndexOf(')') ?? -1
  if (!signature || close < 0) return null
  // The parameter list is the parenthesis the last ')' closes; a tuple return type opens an earlier one.
  let open = close, nest = 0
  for (; open >= 0; open--) { if (signature[open] === ')') nest++; else if (signature[open] === '(' && --nest === 0) break }
  if (open < 0) return null
  const inner = signature.slice(open + 1, close).trim()
  if (!inner) return 0
  let depth = 0, count = 1
  for (const c of inner) {
    if (c === '<' || c === '(' || c === '[' || c === '{') depth++
    else if (c === '>' || c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) count++
  }
  return count
}

/** How many of a snapshot's unresolved call sites, beyond those calling the subject's name, an inbound query lists as possible callers. */
const UNRESOLVED_SHOWN = 10

/**
 * The members a symbol implements or overrides, transitively: a call or reference to one of them may dispatch to the symbol, so an
 * inbound query on an implementation includes them, each row saying which member it went through. The value is the constructed types the symbol
 * implements the member for (closed.ts), '' when they are not all known.
 */
export function dispatchedFrom(db: Database.Database, subject: string): Map<string, string> {
  const via = new Map<string, string>()
  let frontier = [subject]
  // No depth cap: the visited set ends a cycle, and an override chain is as deep as the class hierarchy.
  while (frontier.length) {
    const rows = db.prepare(`select a.target_id, ${closedSql()} as closed from assertion a where a.source_id in (${frontier.map(() => '?').join(',')}) and a.type in ('implements', 'overrides') and a.resolution = 'resolved' and a.target_kind = 'symbol'`).all(...frontier) as Array<{ target_id: string; closed: string | null }>
    frontier = [...new Set(rows.map((r) => r.target_id))].filter((id) => id !== subject && !via.has(id))
    for (const { target_id: id, closed } of rows) if (id !== subject) via.set(id, closed && via.get(id) !== '' ? [...new Set([...(via.get(id)?.split('|') ?? []), ...closed.split('|')])].join('|') : '')
  }
  return via
}

/**
 * Call sites that could reach a symbol without a resolved edge: candidate or ambiguous calls naming it or a member it implements, and
 * unresolved calls. Unresolved calls that call the subject's name come first, those with its parameter count before the rest, then
 * the nearest others by path; a site inside the subject itself is listed only when it calls the subject's name (possible recursion).
 */
function incomingBoundaries(ctx: Ctx, subject: string, via: Map<string, string>): Boundaries & { name_matched: number } {
  const { db } = ctx, limit = ctx.limits.max_rows
  type Row = { id: string; type: string; resolution: string; reason: string; source_id: string }
  const named = [subject, ...via.keys()]
  const candidates = `from assertion_candidate c join assertion a on a.id = c.assertion_id where c.symbol_id in (${named.map(() => '?').join(',')}) and a.type = 'calls' and a.resolution in ('candidate', 'ambiguous')`
  const candidateCount = (db.prepare(`select count(distinct a.id) as n ${candidates}`).get(...named) as { n: number }).n
  const subj = db.prepare('select s.name, s.kind, s.signature, f.path from symbol s join file f on f.id = s.file_id where s.id = ?').get(subject) as { name: string; kind: string; signature: string | null; path: string }
  // A constructor is called by its type's name, which is also its own.
  const arity = parameterCount(subj.signature)
  const byName = `from assertion a where a.type = 'calls' and a.resolution = 'unresolved' and json_extract(a.detail, '$.callee') = ?`
  const nameMatched = (db.prepare(`select count(*) as n ${byName}`).get(subj.name) as { n: number }).n
  const matched = db.prepare(`select a.id, a.type, a.resolution, a.reason, a.source_id, (json_extract(a.detail, '$.arity') = ?) as _arity, ${siteCols(db)} ${byName} order by _arity desc, ${siteOrder(db)} limit ?`).all(arity === null ? null : String(arity), subj.name, limit) as Row[]
  const dir = subj.path.slice(0, subj.path.lastIndexOf('/') + 1)
  // A directory is a range of the site path, which the unresolved-site index serves in order; a prefix is a directory (ends in '/') or empty.
  const nearest = (prefix: string, n: number, exclude: string[]): Row[] => n <= 0 ? [] : !hasSites(db) ? db.prepare(`select a.id, a.type, a.resolution, a.reason, a.source_id from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    where a.resolution = 'unresolved' and a.type = 'calls' and a.source_id <> ? and coalesce(json_extract(a.detail, '$.callee'), '') <> ? and f.path like ? escape '\\'${exclude.length ? ` and a.id not in (${exclude.map(() => '?').join(',')})` : ''} group by a.id order by min(f.path), min(e.start_byte), (select s.qualified_name from symbol s where s.id = a.source_id), a.id limit ?`).all(subject, subj.name, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, ...exclude, n) as Row[] : db.prepare(`select a.id, a.type, a.resolution, a.reason, a.source_id from assertion a
    where a.resolution = 'unresolved' and a.type = 'calls' and a.source_id <> ? and coalesce(json_extract(a.detail, '$.callee'), '') <> ? and a.site_path >= ?${prefix ? ' and a.site_path < ?' : ''}${exclude.length ? ` and a.id not in (${exclude.map(() => '?').join(',')})` : ''} order by a.site_path, a.site_byte, (select s.qualified_name from symbol s where s.id = a.source_id), a.id limit ?`).all(subject, subj.name, prefix, ...(prefix ? [`${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`] : []), ...exclude, n) as Row[]
  const callers = new Set(matched.map((r) => r.id))
  const others = Math.min(UNRESOLVED_SHOWN, limit - matched.length)
  const near = nearest(dir, others, [])
  const rows = [
    ...(db.prepare(`select distinct a.id, a.type, a.resolution, a.reason, a.source_id, ${siteCols(db)} ${candidates} order by ${siteOrder(db)} limit ?`).all(...named, limit) as Row[]),
    ...matched,
    ...near,
    ...nearest('', others - near.length, near.map((r) => r.id)),
  ].slice(0, limit)
  const calls = snapshotSummary(db, ctx.snapshot.id).unresolved_calls
  return {
    count: calls.count + candidateCount,
    name_matched: nameMatched,
    by_reason: { ...calls.by_reason },
    items: rows.map((r) => {
      const site = siteOf(db, r.id)
      return { assertion_id: r.id, type: r.type, reason: r.resolution === 'unresolved' ? r.reason : r.resolution, path: site.path, line: site.start_line, from_id: r.source_id, ...(callers.has(r.id) ? { calls_name: true } : {}) }
    }),
  }
}

/** Every matching unresolved, candidate or ambiguous site is counted; evidence is read only for the first `limit`. */
function boundariesFrom(db: Database.Database, types: string[], where: string, limit: number, ...params: unknown[]): Boundaries {
  const from = `from assertion a where a.type in (${types.map(() => '?').join(',')}) and a.resolution in ('unresolved','candidate','ambiguous') and ${where}`
  const groups = db.prepare(`select a.resolution, a.reason, count(*) as n ${from} group by a.resolution, a.reason`).all(...types, ...params) as Array<{ resolution: string; reason: string | null; n: number }>
  const rows = db.prepare(`select a.id, a.type, a.resolution, a.reason, a.source_id, ${siteCols(db)} ${from} order by ${siteOrder(db)} limit ?`).all(...types, ...params, limit) as Array<{ id: string; type: string; resolution: string; reason: string; source_id: string }>
  return {
    count: groups.reduce((n, g) => n + g.n, 0),
    by_reason: Object.fromEntries(groups.filter((g) => g.resolution === 'unresolved' && g.reason).map((g) => [g.reason!, g.n])),
    items: rows.map((r) => {
      const site = siteOf(db, r.id)
      return { assertion_id: r.id, type: r.type, reason: r.resolution === 'unresolved' ? r.reason : r.resolution, path: site.path, line: site.start_line, from_id: r.source_id }
    }),
  }
}

/** The commit a snapshot was built from, as discovery recorded it; none outside git. */
const snapshotCommit = (db: Database.Database) => (JSON.parse((db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string }).commit
/**
 * FR2005: per symbol, the commits of the default window that change a line inside it, as find_hotspots counts them, for a full envelope;
 * null in a compact or lean one, or when the snapshot has no usable history.
 */
function commitsOf(ctx: Ctx, ids: string[]): Map<string, number> | null {
  if (ctx.compact) return null
  try {
    const history = hotspotHistory(ctx.repo.root, snapshotCommit(ctx.db))
    if (!history.available) return null
    const c = symbolChurn(ctx.db, ctx.repo.root, ctx.snapshot.id, history, MAX_FILES_PER_COMMIT, ids, (h) => ctx.store.read(h))
    return new Map(ids.map((id) => [id, c.get(id)?.commits ?? 0]))
  } catch (e) {
    // A git that fails or times out costs the field, never the answer.
    if (e instanceof ProofmeshError) return null
    throw e
  }
}
/** Whether a file of the snapshot is test code, by its path and project naming. */
const isTestFile = (db: Database.Database, p: string) => { const f = db.prepare('select id from file where path = ?').get(p) as { id: string } | undefined; return f ? inTestCode(db, { path: p, file_id: f.id }, isTestCode) : isTestPath(p) }

/** Compare only regular working files, bounded by the captured size, without following symlinks. */
function matchesSnapshot(live: string, file: { hash: string; size: number }): boolean {
  try {
    if (fs.realpathSync(live) !== live) return false
    const fd = fs.openSync(live, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size !== file.size) return false
      const content = Buffer.alloc(file.size)
      let read = 0
      while (read < content.length) {
        const n = fs.readSync(fd, content, read, content.length - read, null)
        if (!n) return false
        read += n
      }
      return sha256(content) === file.hash
    } finally { fs.closeSync(fd) }
  } catch { return false }
}

/** A location `path:line[:column]` as its indexed file, or the error or reason that answers it alone (FR119, FR2360). */
function locate(ctx: Ctx, location: string): { file: { id: string; path: string }; line: number; column?: number } | { failed: { error: { code: string; message: string } } | { disposition: string; reason: 'not_indexed' } } {
  // The input schema holds every location to path:line, so the pattern matches.
  const m = /^(.+?):(\d+)(?::(\d+))?$/.exec(location)!
  try {
    const file = fileAt(ctx, m[1]!)
    return { file, line: Number(m[2]), ...(m[3] !== undefined ? { column: Number(m[3]) } : {}) }
  } catch (e) {
    if (!(e instanceof ProofmeshError) || e.code !== 'INVALID_ARGUMENT') throw e
    const disposition = e.details.disposition as string | undefined
    if (e.details.detail === 'path_outside_repository') return { failed: { error: { code: 'path_outside_repository', message: e.message } } }
    if (disposition === 'not found') return { failed: { error: { code: 'not_found', message: `${m[1]} is not a file of snapshot ${ctx.snapshot.id}` } } }
    return { failed: { disposition: disposition!, reason: 'not_indexed' } }
  }
}

/**
 * A file named by its repository-relative path (FR089, FR094). `..`, an absolute path inside the repository and backslashes are
 * normalised; a path outside the repository, or one the snapshot does not index, is refused naming its disposition, never answered empty.
 * With anyDisposition, a file no adapter analyses is a file too: a .sql file has history but no symbols (get_cochanges).
 */
function fileAt(ctx: Ctx, raw: string, anyDisposition = false): { id: string; path: string } {
  const abs = path.resolve(ctx.repo.root, raw.replaceAll('\\', '/'))
  const inside = (p: string) => { const r = path.relative(ctx.repo.root, p).split(path.sep).join('/'); return r && r !== '..' && !r.startsWith('../') && !path.isAbsolute(r) ? r : null }
  // The registered root is a real path, so an absolute path through a symlink to it is read as its real path.
  let rel = inside(abs)
  if (!rel) try { rel = inside(fs.realpathSync(abs)) } catch { /* not on disk: outside */ }
  if (!rel) throw new ProofmeshError('INVALID_ARGUMENT', `path ${raw} is outside the repository ${ctx.repo.name} (${ctx.repo.root})`, { detail: 'path_outside_repository', path: raw })
  const f = ctx.db.prepare('select id, disposition from file where path = ?').get(rel) as { id: string; disposition: string } | undefined
  if (!f || (!anyDisposition && f.disposition !== 'indexed')) {
    const disposition = !f ? 'not found' : f.disposition === 'excluded_by_rule' ? 'excluded' : f.disposition
    throw new ProofmeshError('INVALID_ARGUMENT', `path ${rel} is ${disposition} in snapshot ${ctx.snapshot.id}, so no tool can answer for it; workspace_status lists the files with their dispositions`, { detail: 'path_not_indexed', path: rel, disposition })
  }
  return { id: f.id, path: rel }
}

/** The other id of a file and its module symbol, which are one node (FR090): imports are recorded on the file, calls on the module. */
const fileAlias = (db: Database.Database, id: string): string | undefined => id.startsWith('file_')
  ? (db.prepare("select id from symbol where file_id = ? and kind = 'module' order by id limit 1").get(id) as { id: string } | undefined)?.id
  : (db.prepare("select file_id as id from symbol where id = ? and kind = 'module'").get(id) as { id: string } | undefined)?.id

/**
 * The symbols of a file when imports are asked for: an import binds the module symbol, a type or a member the file declares (`use a::Map`,
 * `import static p.Util.f`), and only the syntax tier's candidate rows name it, so the file's importers are the sites naming any of them.
 */
const fileSymbols = (db: Database.Database, fileId: string | undefined, types: readonly string[]): string[] => fileId?.startsWith('file_') && types.includes('imports')
  ? (db.prepare('select id from symbol where file_id = ?').all(fileId) as Array<{ id: string }>).map((r) => r.id)
  : []

/** The note a structure listing carries when it left generated files under its prefix out (FR299). */
const generatedNote = (ctx: Ctx, listing: string, input: Record<string, unknown>): string[] => {
  const prefix = String(input.path_prefix ?? '')
  const note = generatedLeftOut(listing, [...generatedPaths(ctx.db)].filter((p) => p.startsWith(prefix)).length, input.include_generated === true)
  return note ? [note] : []
}

/** get_context_map's default budget_bytes and max_depth (FR920). */
const CONTEXT_BUDGET = 4096, CONTEXT_DEPTH = 2

/** The symbols a name in get_context_map's focus names: an id, else every symbol whose row name is it, else every symbol of that plain name. */
function symbolsNamed(db: Database.Database, name: string): string[] {
  if (db.prepare('select 1 from symbol where id = ?').get(name)) return [name]
  const plain = name.slice(Math.max(name.lastIndexOf('.'), name.lastIndexOf(':')) + 1)
  const all = db.prepare(`${SYMBOL_SQL} where s.name = ? and s.kind <> 'module' order by f.path, s.start_line, s.id`).all(plain) as SymbolRow[]
  const exact = all.filter((s) => leanName(s) === name || s.qualified_name === name)
  const hits = exact.length ? exact : name === plain ? all : []
  if (!hits.length) throw new ProofmeshError('NOT_FOUND', `no symbol named ${name} in this snapshot; find_symbols searches by part of a name`)
  return hits.map((s) => s.id)
}

/** Every symbol a file declares, its module symbol included, in source order: what a file subject stands for in find_tests and trace_paths. */
const fileDeclared = (db: Database.Database, fileId: string): string[] => (db.prepare('select id from symbol where file_id = ? order by start_byte, id').all(fileId) as Array<{ id: string }>).map((r) => r.id)

/** trace_paths over this snapshot, and with a workspace over the member sides of its link files too (FR1261, FR1262). */
function tracePaths(ctx: Ctx, input: Record<string, unknown>, ws: Workspace | null): Partial {
  // The snapshot that holds a node or an assertion: this one, or a member's side of the link file.
  const sideOf = (id: string) => (ws && !id.startsWith('ext_') ? ws.sideOf(id) : null)
  const dbOf = (id: string) => sideOf(id)?.db ?? ctx.db
  const limitations: string[] = [], group: Record<string, string[]> = {}
  const end = (id: unknown, file: unknown, name: string) => {
    if (id === undefined && file === undefined) throw new ProofmeshError('INVALID_ARGUMENT', `give ${name}_id or ${name}_path`)
    // A file is traced as its module symbol, from which its top-level calls go, and as every symbol it declares (FR11390).
    if (file !== undefined) {
      const f = fileAt(ctx, String(file)).id, main = fileAlias(ctx.db, f) ?? f
      const all = fileDeclared(ctx.db, f)
      const more = all.slice(0, ctx.limits.max_rows)
      if (all.length > more.length) limitations.push(`${name}_path ${String(file)} declares ${all.length} symbols: only the first ${more.length} were traced (limits.max_rows).`)
      group[name] = more.filter((x) => x !== main)
      return main
    }
    if (!ctx.db.prepare('select 1 from symbol where id = ?').get(id) && !sideOf(String(id))) throw new ProofmeshError('NOT_FOUND', `symbol ${String(id)} is not in snapshot ${ctx.snapshot.id}${ws ? ' nor in a linked workspace member' : ''}`)
    return String(id)
  }
  const types = (input.types as string[]) ?? ['calls', 'dispatches_to', ...DISPATCH_TYPES]
  const resolutions = (input.resolutions as string[]) ?? ['resolved']
  // A file and its module symbol are one node (FR090): imports run between files, calls from the module, so a path is
  // traced over both and shows the module symbol.
  const moduleOf = new Map<string, string>(), fileOf = new Map<string, string>()
  if (types.includes('imports')) for (const r of ctx.db.prepare("select id, file_id from symbol where kind = 'module' order by id desc").all() as Array<{ id: string; file_id: string }>) { moduleOf.set(r.file_id, r.id); fileOf.set(r.id, r.file_id) }
  const one = (id: string) => moduleOf.get(id) ?? id
  const source = end(input.source_id, input.source_path, 'source'), target = end(input.target_id, input.target_path, 'target')
  if (ctx.diagram) ctx.diagram.traceEnds = [source, target]
  const follow = resolveFollow(ctx.db, input.include_inferred, [source, target, ...(group.source ?? []), ...(group.target ?? [])].filter((id) => !sideOf(id)))
  const sqlite = new SqliteEdges(ctx.db, follow.on ? (nodes) => candidatesFrom(ctx.db, nodes, types) : undefined)
  const withFiles = (nodes: string[]) => [...nodes, ...nodes.flatMap((n) => fileOf.get(n) ?? [])]
  // A hop into another member: the site's assertion, with the link's basis and the repository it enters.
  const runtime = input.include_observed === true && types.includes('calls') ? callGraph(ctx, ws) : null
  const crossing = new Map<string, { basis: Basis }>()
  const edges = {
    receivers: sqlite.receivers,
    outEdges: (nodes: string[], ty: string[], rs: string[]) => {
      const here = nodes.filter((n) => !sideOf(n))
      const out = sqlite.outEdges(withFiles(here), ty, rs).map((e) => ({ ...e, src: one(e.src), dst: one(e.dst) }))
      for (const src of nodes) for (const [dst, assertion_id] of runtime?.outgoing.get(src) ?? []) out.push({ src, dst, assertion_id })
      if (!ws) return out
      // Each member's nodes over its own side, then the links out of every side's nodes, this snapshot's included.
      const bySide = new Map<Side, string[]>()
      for (const n of nodes) { const s = sideOf(n); if (s) bySide.set(s, [...(bySide.get(s) ?? []), n]) }
      for (const [s, ns] of bySide) out.push(...new SqliteEdges(s.db).outEdges(ns, ty, rs))
      const links = [...ws.outbound(ctx.repo.id, ctx.snapshot.id, here, ty), ...[...bySide].flatMap(([s, ns]) => ws.outbound(s.id, s.snapshot_id, ns, ty))]
      for (const l of links) { crossing.set(l.assertion_id, { basis: l.basis }); out.push({ src: l.src, dst: l.target, assertion_id: l.assertion_id }) }
      return out
    },
  }
  const rank = (id: string) => runtime?.hops.has(id) ? id : (id.startsWith('as_') ? assertionKey(dbOf(id), id) : nodeKey(dbOf(id), id))
  const t = trace(edges, { source, target, types, resolutions, sources: group.source, targets: group.target, maxDepth: ctx.limits.max_depth, maxRows: ctx.limits.max_rows, deadline: ctx.started + ctx.limits.timeout_ms, rank })
  // Boundaries and candidate notes are this snapshot's: a member's unresolved sites are its own.
  const expanded = withFiles(t.expanded.filter((n) => !sideOf(n)))
  const boundaries = expanded.length
    // A candidate site the walk followed is no gap in it; one it never follows, for its cap, still is.
    ? boundariesFrom(ctx.db, types, `a.source_id in (${expanded.map(() => '?').join(',')})${follow.on ? ` and not (a.resolution in ('candidate', 'ambiguous') and a.type in (${CANDIDATE_TYPES.map((x) => `'${x}'`).join(',')}) and json_extract(a.detail, '$.more') is null)` : ''}`, ctx.limits.max_rows, ...expanded)
    : NO_BOUNDARIES
  const conclusion = t.paths.length ? 'path_found' : t.stopped_by ? 'no_path_within_bounds' : boundaries.count ? 'no_resolved_path' : 'no_path_exhaustive'
  limitations.unshift(...(conclusion === 'no_path_within_bounds' ? ['No path was found within the limits. This is not evidence that no path exists.']
    : conclusion === 'no_resolved_path' ? ['Unresolved call sites in the explored region could lead to the target.']
    : conclusion === 'no_path_exhaustive' ? ['Exhaustive only for the declared relationship types and resolutions in this snapshot.', 'Calls made from code outside the repository, such as library callbacks, are not modelled.']
    : []))
  const hopType = (a: string) => runtime?.hops.has(a) ? 'runtime' : (dbOf(a).prepare('select type from assertion where id = ?').get(a) as { type: string }).type
  const isDispatch = (type: string) => (DISPATCH_TYPES as readonly string[]).includes(type)
  // Lean states the dispatch caveat only when the path it shows has a dispatch hop, and says when it shows one of several paths.
  if (types.some(isDispatch) && (!ctx.lean || !!t.paths[0]?.assertions.some((a) => isDispatch(hopType(a))))) limitations.push('implements and overrides hops run both ways: a call to an interface or virtual member may dispatch to any implementation, and the path shows the one found.')
  if (runtime) limitations.push(absenceNote)
  limitations.push(...leanReferencesNote(ctx, types))
  limitations.push(...inferredNotes(follow, sitesNaming(ctx.db, expanded, types, 'src'), 2))
  if (ctx.lean && t.paths.length > 1) limitations.push(`${t.paths.length - 1} other shortest path${t.paths.length === 2 ? '' : 's'} of the same length; envelope compact lists them.`)
  if (ws) limitations.push(...ws.limitations, 'A hop into another repository follows its sealed package_symbol link from the call site; dispatch is not followed across repositories. Nodes of another repository carry it; their ids and evidence are of its snapshot.')
  const ids = new Set<string>([source, target, ...t.paths.flatMap((p) => p.nodes), ...t.horizon.map((h) => h.id), ...boundaries.items.map((b) => b.from_id), ...t.explored.flatMap((e) => [e.from, e.to])])
  const nodes: Record<string, unknown> = {}
  for (const id of [...ids].sort(byKey((i) => nodeKey(dbOf(i), i)))) {
    const db = dbOf(id), side = sideOf(id), repository = side ? { repository: { id: side.id, name: side.name, commit: side.commit } } : {}
    const s = db.prepare(`${SYMBOL_SQL} where s.id = ?`).get(id) as SymbolRow | undefined
    if (s) { nodes[id] = { kind: s.kind, name: s.name, qualified_name: s.qualified_name, path: s.path, start_line: s.start_line, ...repository, ...deprecatedTag(db, id) }; continue }
    const x = db.prepare('select module, name from external_symbol where id = ?').get(id) as { module: string; name: string } | undefined
    if (x) { nodes[id] = { kind: 'external', name: x.name, qualified_name: `${x.module}:${x.name}`, path: x.module, start_line: 0 }; continue }
    // A file with no module symbol, such as an imported JSON file.
    const f = db.prepare('select path from file where id = ?').get(id) as { path: string } | undefined
    if (f) nodes[id] = { kind: 'file', name: f.path.slice(f.path.lastIndexOf('/') + 1), qualified_name: f.path, path: f.path, start_line: 1, ...repository }
  }
  const relationships: Record<string, unknown> = {}
  const hopBasis = new Map<string, Basis>()
  // A hop of a path carries its call site, so a reader sees each hop's proof with no request per hop (FR1185).
  const onPath = new Set(t.paths.flatMap((p) => p.assertions))
  for (const id of [...new Set([...t.paths.flatMap((p) => p.assertions), ...t.explored.map((e) => e.assertion_id)])].sort(byKey((i) => assertionKey(dbOf(i), i)))) {
    const observations = runtime?.hops.get(id)
    if (observations) {
      relationships[id] = { type: 'calls', runtime: true, observations: observations.map(({ count, source, window, site }) => ({ count, source, window, ...(site ? { site } : {}) })) }
      continue
    }
    const a = dbOf(id).prepare('select type, origin, resolution, detail from assertion where id = ?').get(id) as { type: string; origin: string; resolution: string; detail: string | null }
    const across = crossing.get(id)
    const basis = across?.basis ?? basisOf(a) ?? 'observed'
    hopBasis.set(id, basis)
    const site = onPath.has(id) ? siteOf(dbOf(id), id) : null
    relationships[id] = { type: a.type, origin: a.origin, basis, rule: across ? 'package_symbol' : a.detail ? ((JSON.parse(a.detail) as { rule?: string }).rule ?? null) : null, ...(site ? { site: { path: site.path, start_line: site.start_line } } : {}) }
  }
  // A path is inferred when any hop is.
  const paths = t.paths.map((p) => p.assertions.some(a => runtime?.hops.has(a)) ? { ...p, runtime: true } : ({ ...p, basis: p.assertions.some((a) => hopBasis.get(a) === 'inferred') ? 'inferred' as const : 'observed' as const }))
  const stop = t.stopped_by ? [t.stopped_by] : []
  // Under the byte budget the explored edges go first, then boundaries, then paths beyond the first: a found path is never cut away.
  const exploredTotal = t.explored.length
  const prune = (data: Record<string, unknown>) => {
    const d = data as { paths: typeof paths; search: { horizon: typeof t.horizon; explored: typeof t.explored; explored_truncated: boolean }; boundaries: Boundary[]; nodes: Record<string, unknown>; relationships: Record<string, unknown> }
    const keep = new Set<string>([source, target, ...d.paths.flatMap((p) => p.nodes), ...d.search.horizon.map((h) => h.id), ...d.boundaries.map((b) => b.from_id), ...d.search.explored.flatMap((e) => [e.from, e.to])])
    const edges = new Set<string>([...d.paths.flatMap((p) => p.assertions), ...d.search.explored.map((e) => e.assertion_id)])
    for (const k of Object.keys(d.nodes)) if (!keep.has(k)) delete d.nodes[k]
    for (const k of Object.keys(d.relationships)) if (!edges.has(k)) delete d.relationships[k]
    if (d.search.explored.length < exploredTotal) d.search.explored_truncated = true
  }
  // The first path's hops, read now: a member's snapshot is closed by the time a lean answer is written.
  const hops = new Map((t.paths[0]?.assertions ?? []).map((a) => [a, { type: hopType(a), site: runtime?.hops.has(a) ? undefined : siteOf(dbOf(a), a) }]))
  return {
    data: { conclusion, paths, search: { levels: t.levels, stopped_by: t.stopped_by, horizon: t.horizon, explored: t.explored, explored_truncated: t.explored_truncated }, boundaries: boundaries.items, nodes, relationships, ...(ws ? { workspace: ws.header } : {}) },
    // The envelope's evidence is this snapshot's; a hop in another repository has its own.
    evidence_ids: [...new Set(t.paths.flatMap((p) => p.assertions.filter((a) => !runtime?.hops.has(a) && !sideOf(a)).flatMap((a) => siteOf(ctx.db, a).evidence)))].sort(byKey((i) => evidenceKey(ctx.db, i))),
    unresolved: { scope: 'query', items: boundaries.items, count: boundaries.count, by_reason: boundaries.by_reason }, stop_reasons: stop, limitations, shrink: ['search.explored', 'boundaries', 'search.horizon', 'paths'], keep: 1, prune,
    // The first path's hops in order: each node at its call to the next (at its declaration for a dispatch hop), then the target (FR098).
    lean: (data) => {
      const p = (data.paths as typeof paths)[0], nodes = data.nodes as Record<string, { kind: string; name: string; qualified_name: string; path: string; start_line: number; repository?: Inbound['repository']; deprecated?: true }>
      return (p?.nodes ?? []).map((id, i) => {
        const n = nodes[id]!, hop = i < p!.assertions.length ? hops.get(p!.assertions[i]!)! : null, type = hop?.type ?? null
        if (n.kind === 'external') return leanRow(n.name, null, null)
        const tags = [...(type !== null && hopBasis.get(p!.assertions[i]!) === 'inferred' ? ['inferred'] : []), ...(n.deprecated ? ['deprecated'] : []), ...(n.repository ? [repoTag(n.repository)] : [])]
        if (type === 'runtime') return leanRow(leanName(n), n.path, n.start_line, ['runtime', ...tags])
        if (type === null || isDispatch(type)) return leanRow(leanName(n), n.path, n.start_line, [...(type ? ['dispatch'] : []), ...tags])
        return leanRow(leanName(n), hop!.site!.path, hop!.site!.start_line, [...(type === 'calls' ? [] : [type]), ...tags])
      })
    },
  }
}

/** A subject's coverage as answers carry it, without the test names find_tests lists as rows. */
const coverageData = ({ tests: _, ...c }: Coverage & { tests: string[] }): Coverage => c
/** find_tests' observed: unchanged while nothing is imported, so such an answer is as before (FR2063, SC-003). */
const observedOf = (cov: Coverage | null, imported: boolean) => !imported ? { available: false, reason: 'No coverage data has been imported for this snapshot.' }
  : !cov ? { available: false, reason: 'No imported coverage report covers these files.' }
  : cov.stale ? { available: false, reason: `The coverage report ${cov.source} is stale for these files: they changed since it was imported.` }
  : { available: true, reason: `The coverage report ${cov.source} (${cov.format}) covers these files.` }

/** Trace registered entry points against one target with the same edge, site and dispatch rules as trace_paths. */
function entryWitnesses(ctx: Ctx, roots: EntryPoint[], target: string, alternatives: boolean) {
  if (!ctx.db.prepare('select 1 from symbol where id = ?').get(target)) throw new ProofmeshError('NOT_FOUND', `symbol ${target} is not in snapshot ${ctx.snapshot.id}`)
  const types = ['exposes', 'runs', 'handles', 'calls', ...DISPATCH_TYPES]
  const source = new SqliteEdges(ctx.db), deadline = ctx.started + ctx.limits.timeout_ms
  const rank = (id: string) => id.startsWith('as_') ? assertionKey(ctx.db, id) : nodeKey(ctx.db, id)
  const stops = new Set<'max_depth' | 'max_rows' | 'timeout'>()
  const expanded = new Set<string>()
  const hits = []
  for (const root of roots) {
    if (Date.now() >= deadline) { stops.add('timeout'); break }
    const id = root.id ?? (root.kind === 'module' || root.name === null
      ? fileAlias(ctx.db, fileAt(ctx, root.path).id) : undefined)
    if (!id) continue
    const result = trace(source, { source: id, target, types, resolutions: ['resolved'], maxDepth: ctx.limits.max_depth, maxRows: ctx.limits.max_rows, deadline, rank })
    for (const visited of result.expanded) expanded.add(visited)
    if (result.stopped_by) stops.add(result.stopped_by)
    if (!result.paths.length) continue
    const witnesses = result.paths.slice(0, alternatives ? 2 : 1).map((p) => p.assertions.map((assertion_id, i) => {
      const a = ctx.db.prepare('select type, origin, resolution, detail from assertion where id = ?').get(assertion_id) as { type: string; origin: string; resolution: string; detail: string | null }
      const site = siteOf(ctx.db, assertion_id)
      return { from: p.nodes[i]!, to: p.nodes[i + 1]!, assertion_id, type: a.type, basis: basisOf(a)!, path: site.path, line: site.start_line, evidence_ids: site.evidence }
    }))
    hits.push({ ...root, id, witnesses })
  }
  const boundaries: Boundary[] = [], byReason: Record<string, number> = {}
  let count = 0
  const ids = [...expanded]
  for (let i = 0; i < ids.length; i += 400) {
    const group = ids.slice(i, i + 400)
    const found = boundariesFrom(ctx.db, types, `a.source_id in (${group.map(() => '?').join(',')})`, Math.max(0, ctx.limits.max_rows - boundaries.length), ...group)
    boundaries.push(...found.items)
    count += found.count
    for (const [reason, n] of Object.entries(found.by_reason)) byReason[reason] = (byReason[reason] ?? 0) + n
  }
  return { hits, stops: [...stops], unresolved: { scope: 'query' as const, items: boundaries, count, by_reason: byReason } }
}

// The partly read files of a snapshot and their lowercased text, kept for the last few snapshots so repeated calls and pages read no blob twice (#972).
const manifestCache = new Map<string, { files: Array<{ path: string; hash: string | null }>; texts: Map<string, string> }>()

/**
 * The note for Kubernetes manifests read only in part (`{{ }}` or invalid YAML): a workload or service in them may be missing, so it is on every answer
 * that could hold one, with the files whose path or text matches the query first and the total count (FR9925, FR10080 to FR10082, #972).
 */
function unreadManifestNote(ctx: Ctx, lowerText: string): string | undefined {
  let cached = manifestCache.get(`${ctx.dataDir}:${ctx.snapshot.id}`)
  if (!cached) {
    cached = { files: ctx.db.prepare("select path, content_hash as hash from file where disposition_detail glob 'templated*' or disposition_detail glob 'invalid_yaml*' or disposition_detail glob 'nesting_limit*' order by path").all() as Array<{ path: string; hash: string | null }>, texts: new Map() }
    manifestCache.set(`${ctx.dataDir}:${ctx.snapshot.id}`, cached)
    if (manifestCache.size > 4) manifestCache.delete(manifestCache.keys().next().value!)
  }
  const { files, texts } = cached
  if (!files.length) return undefined
  const named = files.filter((f) => lowerText && f.path.toLowerCase().includes(lowerText))
  // shortcut: file text is read for at most 200 files outside the path matches, so a match past them is listed by path order; raise it if a large chart repository needs more.
  const rest = files.filter((f) => !named.includes(f))
  const textOf = (f: { path: string; hash: string | null }) => { if (!texts.has(f.path)) texts.set(f.path, f.hash ? ctx.store.read(f.hash)?.toString('utf8').toLowerCase() ?? '' : ''); return texts.get(f.path)! }
  const texted = lowerText ? rest.slice(0, 200).filter((f) => textOf(f).includes(lowerText)) : []
  const listed = [...named, ...texted, ...rest.filter((f) => !texted.includes(f))].slice(0, 3).map((f) => f.path)
  return `Kubernetes manifests written with {{ }} or not valid YAML are read only in part (${listed.join(', ')}${files.length > listed.length ? `, and ${files.length - listed.length} more` : ''}): a workload or service in them may be missing from this answer.`
}

const IMPL: Record<ToolName, (ctx: Ctx, input: Record<string, unknown>) => Partial> = {
  workspace_status(ctx, input) {
    // Keep per-file replay bindings out of status reads on large snapshots.
    const metadata = ctx.db.prepare(`select key, value from meta where key in
      ('adapters', 'analysis_config', 'census', 'doc_links', 'env_vars', 'ffi_seams', 'generated_policy', 'git', 'module_cycles', 'secrets_redacted')`).all() as Array<{ key: string; value: string }>
    const meta = Object.fromEntries(metadata.map(m => [m.key, m.value]))
    // File rows only when asked: on a large repository they would spend the row budget on unsupported files before anything useful.
    const ask = input.files as { disposition?: string[]; path_prefix?: string } | undefined
    const all = ask
      ? ctx.db.prepare(`select path, disposition, disposition_detail as detail, language, capabilities from file where (? is null or path like ? escape '\\')${ask.disposition ? ` and disposition in (${ask.disposition.map(() => '?').join(',')})` : ''} order by path limit ? offset ?`)
        .all(ask.path_prefix ?? null, ask.path_prefix ? `${ask.path_prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null, ...(ask.disposition ?? []), ctx.limits.max_rows + 1, ctx.page.offset) as Array<{ path: string; disposition: string; detail: string | null; language: string | null; capabilities: string }>
      : []
    const files = all.slice(0, ctx.limits.max_rows).map((f) => ({ ...f, capabilities: JSON.parse(f.capabilities) as Record<string, string> }))
    const unsupported = new Map<string, number>()
    const groups = new Map<string, { disposition: string; detail: string | null; extension: string; files: number }>()
    for (const f of ctx.db.prepare('select path, disposition, disposition_detail as detail from file').all() as Array<{ path: string; disposition: string; detail: string | null }>) {
      const name = f.path.slice(f.path.lastIndexOf('/') + 1), dot = name.lastIndexOf('.')
      const extension = dot > 0 ? name.slice(dot).toLowerCase() : name
      if (f.disposition === 'unsupported' && f.detail?.startsWith('no_adapter:')) {
        unsupported.set(extension, (unsupported.get(extension) ?? 0) + 1)
      }
      const key = `${f.disposition}\u0000${f.detail ?? ''}\u0000${extension}`
      const g = groups.get(key) ?? { disposition: f.disposition, detail: f.detail, extension, files: 0 }
      g.files++
      groups.set(key, g)
    }
    // The census is built when the snapshot is (FR136); one sealed before it answers no rows and says so.
    const censusRows = meta.census ? (JSON.parse(meta.census) as Array<{ kind: string; language: string; files: number }>) : []
    const languages = censusRows
    const cycles = (meta.module_cycles ? JSON.parse(meta.module_cycles) : []) as ModuleCycle[]
    const docMentions = { ...mentionCounts(ctx.db), stale: meta.doc_links ? (JSON.parse(meta.doc_links) as { stale: unknown[] }).stale.length : 0 }
    const failedFiles = ctx.db.prepare("select path, coalesce(disposition_detail, 'adapter_failure') as reason from file where disposition = 'failed' order by path").all() as Array<{ path: string; reason: string }>
    const fileSummary = [...groups.values()].sort((a, b) => b.files - a.files || (a.extension < b.extension ? -1 : 1)).slice(0, 50)
    const extensionRanking = [...unsupported].map(([extension, files]) => ({ extension, files }))
      .sort((a, b) => b.files - a.files || (a.extension < b.extension ? -1 : 1))
    const failed = lastIndexFailure(ctx.catalog, ctx.repo.id), coverage = ctx.catalog.coverageImports(ctx.repo.id)
    // Environment variables, when the snapshot found any (FR2266): a dynamic read leaves its file's set of variables incomplete.
    const facts = meta.env_vars ? [...envFacts(ctx.db).values()] : []
    const envVars = meta.env_vars ? { variables: facts.length, undefined_in_repository: facts.filter((f) => f.undefined_in_repository).length, unread: facts.filter((f) => f.unread).length,
      dynamic_reads: (ctx.db.prepare("select count(*) as n from assertion where type = 'reads_env' and resolution = 'unresolved'").get() as { n: number }).n, incomplete_files: (JSON.parse(meta.env_vars) as { incomplete: string[] }).incomplete.slice(0, ctx.limits.max_rows) } : undefined
    // Configuration keys, when the snapshot found a file or variable that defines any (#883): the keys read but defined nowhere, and defined but never read.
    const configAll = ctx.db.prepare("select 1 from assertion where type = 'defines_config' limit 1").get() ? [...configFacts(ctx.db).values()] : []
    const configKeys = configAll.length ? { keys: configAll.length, undefined_in_repository: configAll.filter((f) => f.undefined_in_repository).length, unread: configAll.filter((f) => f.unread).length,
      first_undefined: configAll.filter((f) => f.undefined_in_repository).map((f) => f.name).slice(0, ctx.limits.max_rows), first_unread: configAll.filter((f) => f.unread).map((f) => f.name).slice(0, ctx.limits.max_rows) } : undefined
    // Files whose captured copy has a credential overwritten, counted by rule; the snapshot holds no value (FR9404).
    const byFile = meta.secrets_redacted ? Object.values(JSON.parse(meta.secrets_redacted) as Record<string, Record<string, number>>) : []
    const redacted = byFile.length ? { files: byFile.length, by_rule: Object.fromEntries([...new Set(byFile.flatMap(Object.keys))].sort().map((k) => [k, byFile.filter((f) => f[k]).length])) } : undefined
    return {
      data: {
        repository: { id: ctx.repo.id, name: ctx.repo.name, git: JSON.parse(meta.git ?? '{"available":false}') },
        adapters: (JSON.parse(meta.adapters ?? '[]') as Array<Record<string, unknown>>).map((a) => ({ id: a.id, version: a.version, protocol_version: a.protocol_version, languages: a.languages })),
        analysis: {
          mode: ctx.snapshot.analysis_mode,
          // The policy the snapshot was built with; null for one sealed before the policy was recorded.
          generated_policy: meta.generated_policy ? (JSON.parse(meta.generated_policy) as Record<string, unknown>) : null,
          config: meta.analysis_config ? (JSON.parse(meta.analysis_config) as Record<string, unknown>) : null,
          generated_sources: ctx.snapshot.analysis_mode === 'trusted_build'
            ? 'Build logic ran, so source generators and build-time code generation took part; generated files on disk are indexed like any other unless an exclusion rule or git ignore leaves them out.'
            : 'No build logic ran, so no source generator or build-time code generation took part: names they would add do not bind and are reported as unresolved. Generated files already on disk are indexed like any other unless an exclusion rule or git ignore leaves them out.',
          dependencies: (JSON.parse(meta.adapters ?? '[]') as Array<{ id: string; analysis_mode?: string; external_inputs?: string[] }>).map((a) => {
            const missing = (a.external_inputs ?? []).filter((i) => i.endsWith(' missing'))
            return { adapter: a.id, analysis_mode: a.analysis_mode ?? ctx.snapshot.analysis_mode, inputs_read: (a.external_inputs ?? []).length - missing.length, inputs_missing: missing.length, missing: missing.slice(0, 20) }
          }),
        },
        files,
        file_summary: fileSummary,
        ...(failedFiles.length ? { failed_files: failedFiles.slice(0, ctx.limits.max_rows) } : {}),
        unsupported_extensions: extensionRanking.slice(0, ctx.limits.max_rows),
        languages,
        // The FFI seams by mechanism (FR467); empty for a snapshot sealed before the FFI rules, or with none.
        ffi_seams: (meta.ffi_seams ? JSON.parse(meta.ffi_seams) : {}) as Record<string, number>,
        doc_mentions: docMentions,
        ...(envVars ? { env_vars: envVars } : {}),
        ...(configKeys ? { config_keys: configKeys } : {}),
        ...(redacted ? { redacted_secrets: redacted } : {}),
        hubs: input.include_generated === true ? hubsOf(ctx.db, true) : snapshotSummary(ctx.db, ctx.snapshot.id).hubs,
        module_cycles: cycles,
        jobs: ctx.catalog.openJobs(ctx.repo.id),
        calls: { sites: snapshotSummary(ctx.db, ctx.snapshot.id).call_sites, unresolved: snapshotSummary(ctx.db, ctx.snapshot.id).unresolved_calls.count, by_reason: snapshotSummary(ctx.db, ctx.snapshot.id).unresolved_calls.by_reason, dependency_missing_by_package: snapshotSummary(ctx.db, ctx.snapshot.id).unresolved_calls.dependency_missing_by_package },
        // Coverage imports, only when there are any (FR2066): a file is stale when its content in this snapshot differs from the one at import.
        ...(coverage.length ? { coverage: coverage.map((c) => ({ source: c.source, format: c.format, imported_at: c.imported_at, window: c.window, files_matched: Object.keys(c.files).length, stale_files: Object.entries(c.files).filter(([p, f]) => (ctx.db.prepare('select content_hash from file where path = ?').get(p) as { content_hash: string | null } | undefined)?.content_hash !== f.hash).length })) } : {}),
      },
      stop_reasons: all.length > ctx.limits.max_rows ? ['max_rows'] : [],
      // Every list that grows with the repository can be cut, the inventory of languages last, so the answer always fits max_bytes (#1095).
      shrink: ['files', 'module_cycles[].edges', 'failed_files', 'unsupported_extensions', 'hubs', 'languages'],
      more: all.length > ctx.limits.max_rows,
      limitations: [
        ...(failed ? [`Warning: ${failed.note}; this answer is from snapshot ${ctx.snapshot.id}, which an earlier index published.`] : []),
        ...(envVars?.dynamic_reads ? [`${envVars.dynamic_reads} environment variable read${envVars.dynamic_reads === 1 ? '' : 's'} name${envVars.dynamic_reads === 1 ? 's' : ''} the variable dynamically (dynamic_name), so the variables read in ${envVars.incomplete_files.join(', ')} are incomplete.`] : []),
        ...(docMentions.stale ? [`${docMentions.stale} doc mention${docMentions.stale === 1 ? '' : 's'} name code that was renamed, moved or deleted; find_stale_mentions (profile extra) lists ${docMentions.stale === 1 ? 'it' : 'them'} with ${docMentions.stale === 1 ? 'its' : 'their'} file and line.`] : []),
        // A cycle across many modules has hundreds of edges: the note names the first few, and module_cycles holds them all (#1095).
        ...cycles.map((c) => `Warning: build modules ${c.modules.join(', ')} form a cycle through syntax-tier name matches, and ${c.ecosystem} forbids module cycles; the edges are ${c.edges.slice(0, CYCLE_EDGES_NOTED).map((e) => `${e.from} to ${e.to} (${e.type}, ${e.sites} site${e.sites === 1 ? '' : 's'}, first ${e.path}:${e.line})`).join(', ')}${c.edges.length > CYCLE_EDGES_NOTED ? `, and ${c.edges.length - CYCLE_EDGES_NOTED} more in module_cycles` : ''}.`),
        ...[generatedLeftOut('hubs', (ctx.db.prepare("select count(*) as n from file where json_extract(capabilities, '$.generated') = 'true'").get() as { n: number }).n, input.include_generated === true)].filter((n): n is string => !!n),
        ...(extensionRanking.length > ctx.limits.max_rows ? [`Showing the ${ctx.limits.max_rows} most frequent of ${extensionRanking.length} unsupported extensions. Increase limits.max_rows for more.`] : []),
        ...(ask ? [] : ['No file rows were asked for: file_summary groups the files by disposition, reason and extension; pass files to list rows.']),
        ...(!meta.census ? ['This snapshot was sealed before the language census existed, so languages is empty; index again to build it.'] : []),
        ...(meta.census && !censusRows.some((r) => r.kind === 'code' || r.kind === 'template') ? ['No code was recognised in this repository: the rows are data and prose files.'] : []),
        ...(censusRows.at(-1)?.language === 'other' ? [`The languages list ends with an other row that sums ${censusRows.at(-1)!.files} files of the smallest rows beyond the first ${censusRows.length - 1}; the census keeps at most ${censusRows.length} rows.`] : []),
      ],
    }
  },

  find_symbols(ctx, input) {
    // Without text, every symbol of the kinds asked for: every environment variable, say (FR2264).
    if (input.text === undefined && !input.kinds) throw new ProofmeshError('INVALID_ARGUMENT', 'give text, or kinds to list every symbol of those kinds')
    const text = String(input.text ?? '')
    const escape = (t: string) => t.replace(/[\\%_]/g, (c) => `\\${c}`)
    const lower = text.toLowerCase(), trigram = [...text].length >= 3
    const kinds = input.kinds as string[] | undefined
    const prefix = input.path_prefix as string | undefined
    // Ranked and limited in SQL: a broad term matches thousands of symbols through their namespace on a large repository. A term of three or more
    // characters is first matched in the trigram index, which only narrows the candidates: the LIKE tests still decide, so escaping and case are unchanged.
    const rows = ctx.db.prepare(`${SYMBOL_SQL}
      where s.id in (select symbol_id from symbol_fts where ${trigram ? 'symbol_fts match @phrase and ' : ''}(name like @like escape '\\' or qualified_name like @like escape '\\'))
      ${kinds ? `and s.kind in (${kinds.map((_, i) => `@k${i}`).join(',')})` : ''}
      ${input.include_tests === false ? `and pm_is_test(f.path, ${rolesSql(ctx.db)}) = 0` : ''}
      ${prefix ? "and f.path like @path escape '\\'" : ''}
      order by case when lower(s.name) = @lower then 0 when lower(s.name) like @prefix escape '\\' then 1 when lower(s.name) like @like escape '\\' then 2 else 3 end,
        ${input.include_tests === false ? '' : `pm_is_test(f.path, ${rolesSql(ctx.db)}),`}
        case when lower(s.name) = @lower and s.kind <> 'module' and s.kind <> 'project' and exists (select 1 from symbol p where p.file_id = s.file_id and p.kind in ('function', 'method', 'constructor')
            and p.qualified_name = substr(s.qualified_name, 1, length(s.qualified_name) - length(s.name) - 1)) then 5
          else case s.kind when 'project' then 0 when 'module' then 4 when 'method' then 3 when 'function' then 3 when 'property' then 3 when 'field' then 3
          when 'constructor' then 3 when 'variable' then 3 else 1 end end,
        s.qualified_name, f.path, s.start_line, s.start_byte, s.kind, s.id
      limit @limit offset @offset`).all({ like: `%${escape(text)}%`, ...(trigram ? { phrase: `"${text.replace(/"/g, '""')}"` } : {}), prefix: `${escape(lower)}%`, lower, limit: ctx.limits.max_rows + 1, offset: ctx.page.offset, ...(prefix ? { path: `${escape(prefix)}%` } : {}), ...Object.fromEntries((kinds ?? []).map((k, i) => [`k${i}`, k])) }) as SymbolRow[]
    const notebooks = notebookLocations(ctx)
    const docs = input.include === 'doc' ? summaries(ctx.db, rows.map((s) => s.id)) : new Map<string, string>()
    const env = rows.some((s) => s.kind === 'env_var') ? envFacts(ctx.db, rows.filter((s) => s.kind === 'env_var').map((s) => s.id)) : new Map<string, EnvFacts>()
    const page = rows.slice(0, ctx.limits.max_rows), measured = metricsOf(ctx.db, page.map((s) => s.id)), cond = conditionals(ctx.db, page.filter((s) => s.kind === 'workload' || s.kind === 'service').map((s) => s.id))
    // A function, method or constructor row carries its metrics (FR2302).
    const symbols = withRoles(ctx.db, page.map(s => ({ ...publicSymbol(s), ...notebooks.forSymbol(s), ...(docs.has(s.id) ? { summary: docs.get(s.id)! } : {}), ...env.get(s.id), ...(measured.has(s.id) ? { metrics: measured.get(s.id)! } : {}), ...(cond.has(s.id) ? { conditional: cond.get(s.id)! } : {}) })))
    // A path prefix that names no indexed file says so, so an empty answer is not read as "no such symbol" (FR015).
    const noPath = prefix !== undefined && !ctx.db.prepare("select 1 from file where disposition = 'indexed' and path like ? escape '\\' limit 1").get(`${escape(prefix)}%`)
    // A manifest written with `{{ }}` or not valid YAML may hold a workload or service that was not read, so a miss is not "none in this repository" (FR9925).
    const unreadManifests = !kinds || kinds.includes('workload') || kinds.includes('service') ? unreadManifestNote(ctx, lower) : undefined
    return { data: { symbols }, stop_reasons: rows.length > ctx.limits.max_rows ? ['max_rows'] : [], more: rows.length > ctx.limits.max_rows, shrink: 'symbols', lean: (data) => (data.symbols as typeof symbols).map((sym) => `${symbolRow(sym, input.include_ids === true)}${'summary' in sym ? ` doc=${quote(sym.summary as string)}` : ''}${env.has(sym.id) ? ` ${envTags(env.get(sym.id)!).join(' ')}` : ''}${'conditional' in sym ? ` conditional=${quote(sym.conditional as string)}` : ''}`), limitations: [...(cond.size ? [`${cond.size === 1 ? 'A workload or service here is' : `${cond.size} workloads or services here are`} written inside a Helm template block ({{ if }}, {{ with }} or {{ range }}) and exist only when the chart renders it; each row's conditional= names the block.`] : []), ...(input.include_tests === false ? [TEST_FILTER_NOTE] : []), ...(unreadManifests ? [unreadManifests] : []), ...(noPath ? [`No indexed file is under path_prefix ${prefix}; the search covered nothing.`] : [])] }
  },

  analyze_impact(ctx, input) {
    const subjects = [...((input.subject_ids as string[] | undefined) ?? []), ...((input.paths as string[] | undefined) ?? []).map((p) => fileAt(ctx, p).id)]
    if (!subjects.length) throw new ProofmeshError('INVALID_ARGUMENT', 'name at least one subject_id or path')
    for (const id of subjects) if (!ctx.db.prepare(`select 1 from ${id.startsWith('ext_') ? 'external_symbol' : id.startsWith('file_') ? 'file' : 'symbol'} where id = ?`).get(id)) throw new ProofmeshError('NOT_FOUND', `symbol ${id} is not in snapshot ${ctx.snapshot.id}`)
    // An environment variable reaches the code that reads it (FR2265); other subjects keep the default types, and their answers their bytes.
    const env = subjects.some((id) => ctx.db.prepare("select 1 from symbol where id = ? and kind = 'env_var'").get(id))
    // A changed file reaches the files that import it, so a file subject follows imports unless the caller names the types.
    const files = subjects.every((id) => id.startsWith('file_') || fileAlias(ctx.db, id) !== undefined)
    // An interface or a type alias is used as a type, which only a reference edge records: its subjects follow references by default.
    const typeOnly = subjects.every((id) => isTypeSubject(ctx.db, id))
    const types = (input.types as string[] | undefined) ?? [...IMPACT_TYPES, ...(env ? ['reads_env'] : []), ...(files ? ['imports'] : []), ...(typeOnly ? ['references'] : [])]
    const follow = resolveFollow(ctx.db, input.include_inferred, subjects)
    const across = input.include_workspace === true
    const { reached_by, sites, referenced, ...r } = analyzeImpact(ctx.db, ctx.snapshot.id, subjects, types, ctx.limits.max_depth, across || input.include_observed === true ? Number.MAX_SAFE_INTEGER : ctx.limits.max_rows, undefined, follow.on, undefined, !types.includes('references') && !files && !env)
    // FR903: dependents in the other members of this repository's workspaces, through the packages it builds, after the local walk.
    const ws = across ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, (w) => {
      const reached = new Map<string, number>(), { membersOf } = structure(ctx.db, ctx.snapshot.id)
      for (const id of subjects) for (const m of [id, ...(membersOf.get(id) ?? [])]) reached.set(m, 0)
      for (const d of r.dependents) if (!reached.has(d.id)) reached.set(d.id, d.depth)
      return { header: w.header, limitations: w.limitations, ...workspaceDependents(w, reached, types, ctx.limits.max_depth) }
    }) : null
    if (ws) {
      const all: Array<Impact['dependents'][number] & { repository?: WorkspaceDependent['repository'] }> = [...r.dependents, ...ws.dependents]
      all.sort((a, b) => a.depth - b.depth || (a.repository?.name ?? '').localeCompare(b.repository?.name ?? '') || a.qualified_name.localeCompare(b.qualified_name) || a.path.localeCompare(b.path))
      r.dependents = input.include_observed === true ? all : all.slice(0, ctx.limits.max_rows)
      r.totals.dependents += ws.dependents.length
      for (const d of ws.dependents) { r.totals.by_basis[d.basis]++; r.totals.by_depth[String(d.depth)] = (r.totals.by_depth[String(d.depth)] ?? 0) + 1 }
      if (ws.stopped && !r.stopped_by) r.stopped_by = 'max_depth'
    }
    if (ctx.diagram) {
      const edge = ctx.db.prepare('select target_id, type, resolution, origin, detail from assertion where id = ?')
      for (const row of r.dependents) {
        const via = reached_by.get(row.id)
        if (!via) continue
        const a = edge.get(via) as { target_id: string | null; type: string; resolution: string; origin: string; detail: string | null }
        if (a.target_id) ctx.diagram.impact.set(row.id, { to: a.target_id, type: a.type, basis: basisOf(a)! })
      }
    }
    const calls = snapshotSummary(ctx.db, ctx.snapshot.id).unresolved_calls
    // Lean states only what applies to this answer; the tool description carries the standing caveat.
    const limitations = [
      ...(ctx.lean ? [] : ['Potential impact, not a safety proof: only resolved relationships of the listed types are followed.']),
      ...(calls.count ? [`${calls.count} unresolved call site${calls.count === 1 ? '' : 's'} in this snapshot ${calls.count === 1 ? 'has an unknown target and' : 'have unknown targets and'} could also reach these symbols.`] : []),
      ...(r.stopped_by ? [`The search stopped at the ${r.stopped_by === 'max_depth' ? 'depth limit' : 'node budget'}; more code may be affected.`] : []),
      ...(referenced ? [`${referenced} dependent${referenced === 1 ? ' only references' : 's only reference'} the subject or its members (a type, a property read; no call): listed at depth 1 and not followed further; add references to types to follow them at every depth.`] : []),
      ...inferredNotes(follow, sites, subjects.length),
      ...(!types.includes('imports') && subjects.some((id) => id.startsWith('file_') || fileAlias(ctx.db, id) !== undefined) ? ['A file is reached only through imports; add imports to types for the files that depend on it.'] : []),
      ...(((n) => n ? [unresolvedRendersNote(n)] : [])(Math.max(0, ...subjects.map((id) => unresolvedRendersNear(ctx.db, ((ctx.db.prepare(id.startsWith('file_') ? 'select path from file where id = ?' : 'select f.path from symbol s join file f on f.id = s.file_id where s.id = ?').get(id) as { path: string } | undefined)?.path) ?? ''))))),
      ...leanReferencesNote(ctx, types),
      ...(ws ? [...ws.limitations, ...mismatchNotes(ws.notes), ...(ws.dependents.length ? ['Dependents in other repositories carry their repository; by_project, by_area and by_team count this repository\'s dependents only.'] : [])] : []),
    ]
    const stop: Array<'max_depth' | 'max_rows' | 'timeout'> = [...(r.stopped_by === 'max_depth' ? ['max_depth' as const] : []), ...(r.stopped_by === 'node_budget' || r.totals.dependents > ctx.limits.max_rows ? ['max_rows' as const] : [])]
    const counts = findingCounts(ctx.db, ctx.catalog.sarifImports(ctx.repo.id)), advised = advisoryCounts(ctx.db, ctx.catalog.advisoryImports(ctx.repo.id))
    // A dependent in another repository is from its own snapshot, whose findings and advisories are not asked here.
    const rows = impactRows(ctx, r.dependents, reached_by).map((x) => 'repository' in x && x.repository ? x : { ...x, ...(counts.get(x.id) ? { findings: counts.get(x.id)! } : {}), ...(advised.get(x.id) ? { advisories: advised.get(x.id)! } : {}) })
    const run = (w: Workspace | null) => runtimeDependents(ctx, w, subjects, types, false)
    const runtime = input.include_observed === true && types.includes('calls') ? (across ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, run) : run(null)) : null
    const staticIds = new Set(rows.map(x => x.id))
    const extra = (runtime?.rows ?? []).filter(x => !staticIds.has(x.id)).map(({ chain, ...row }) => row)
    const addGroup = (groups: Array<{name: string; count: number}>, name: string) => {
      const group = groups.find(g => g.name === name)
      if (group) group.count++
      else groups.push({name, count: 1})
    }
    for (const row of extra) {
      r.totals.by_depth[row.depth] = (r.totals.by_depth[row.depth] ?? 0) + 1
      if (row.repository) continue
      addGroup(r.totals.by_area, areaOf(row.path))
      addGroup(r.totals.by_project, row.project ?? '(no project)')
      if (row.project) {
        const teams = ctx.db.prepare("select distinct t.qualified_name as name from assertion a join symbol p on p.id=a.source_id join symbol t on t.id=a.target_id where a.type='owned_by' and p.kind='project' and p.qualified_name=?").all(row.project) as Array<{name: string}>
        for (const team of teams) addGroup(r.totals.by_team, team.name)
      }
    }
    if (extra.length) for (const groups of [r.totals.by_area, r.totals.by_project, r.totals.by_team]) groups.sort((a, b) => b.count - a.count || cmp(a.name, b.name))
    r.totals.dependents += extra.length
    if (runtime) limitations.push(absenceNote)
    if (runtime?.stopped) {
      stop.push(runtime.stopped === 'node_budget' ? 'max_rows' : runtime.stopped)
      limitations.push(`Runtime traversal stopped at ${runtime.stopped}.`)
    }
    if (extra.length && r.totals.dependents > ctx.limits.max_rows && !stop.includes('max_rows')) stop.push('max_rows')
    return {
      data: { subjects, types, ...r, dependents: extra.length ? [...rows, ...extra].sort((a, b) => a.depth - b.depth || cmp(a.qualified_name, b.qualified_name)).slice(0, ctx.limits.max_rows) : rows.slice(0, ctx.limits.max_rows), ...(ws ? { workspace: ws.header } : {}) }, stop_reasons: stop, limitations, shrink: 'dependents', total: r.totals.dependents,
      lean: (data) => (data.dependents as Array<typeof rows[number] | typeof extra[number]>).map((x) => 'runtime' in x ? leanRow(leanName(x), x.path, x.line, ['runtime', `depth=${x.depth}`]) : leanRow(leanName(x), x.site?.path ?? x.path, x.site?.start_line ?? x.line, [`depth=${x.depth}`, ...(x.relationship === 'dispatch' ? ['dispatch'] : types.length > 1 ? [x.relationship] : []), ...('repository' in x && x.repository ? [repoTag(x.repository)] : []), ...(x.basis === 'inferred' ? ['inferred'] : []), ...('deprecated' in x && x.deprecated ? ['deprecated'] : []), ...('findings' in x && x.findings ? [`findings=${x.findings}`] : []), ...('advisories' in x && x.advisories ? [`advisories=${x.advisories}`] : [])])),
    }
  },

  request_index(ctx) {
    const { id, created } = startIndex(ctx)
    return { data: { job: ctx.catalog.job(id)!, started: created }, limitations: created ? [] : ['An index job for this repository is already queued or running; its ID is returned instead of a second job.'] }
  },

  impact_completeness(ctx, input) {
    const root = ctx.repo.root
    const commit = (rev: string) => {
      const g = gitInfo(root, rev)
      if (!g.commit) throw new ProofmeshError('INVALID_ARGUMENT', g.available ? `${rev} names no commit in ${ctx.repo.name}` : `${root} is not the top of a git working tree, so it has no commits`, { detail: 'unknown_commit', rev })
      return g.commit
    }
    const base = commit(String(input.base)), head = input.head === undefined ? null : commit(String(input.head))
    // Each side is the sealed snapshot of its commit, or for the working tree the current snapshot while it matches the tree (FR109).
    const baseRow = ctx.catalog.snapshotOfCommit(ctx.repo.id, base)
    const headRow = head ? ctx.catalog.snapshotOfCommit(ctx.repo.id, head) : ctx.catalog.currentSnapshot(ctx.repo.id)?.id === ctx.snapshot.id && treeFreshness(ctx.db, ctx.dataDir, root, ctx.repo.id).current ? ctx.snapshot : undefined
    const sides = { base: { commit: base, snapshot_id: baseRow?.id ?? null }, head: { commit: head, snapshot_id: headRow?.id ?? null } }
    const zero = { changed_symbols: 0, dependents: 0, changed: 0, tested: 0, neither: 0, by_basis: { observed: 0, inferred: 0 } }
    const missing = [...(headRow ? [] : [head]), ...(baseRow ? [] : [base])]
    if (missing.length) {
      if (ctx.diagram) throw new ProofmeshError('SNAPSHOT_UNAVAILABLE', 'Index both revisions before exporting an impact_completeness diagram.')
      // One index job per repository at a time: the first missing side now, the other on a later call.
      const { id: job, created } = startIndex(ctx, missing[0] ?? undefined)
      const side = missing[0] ?? 'the working tree'
      return {
        data: { ...sides, pending: [{ commit: missing[0]!, job_id: job }], changed: [], totals: zero },
        limitations: [`No snapshot of ${side} yet; ${created ? `index job ${job} builds it` : `index job ${job}, already running, must finish before ${side} can be indexed`}. Call again when get_job reports it finished${missing.length > 1 ? `; ${missing[1] ?? 'the working tree'} is indexed after it` : ''}.`],
        lean: () => [],
      }
    }
    const open = (row: NonNullable<typeof baseRow>) => (row.id === ctx.snapshot.id ? ctx.db : openSnapshot(ctx.catalog, row))
    const baseDb = open(baseRow!), headDb = open(headRow!)
    try {
      const diff = diffLines(root, base, head)
      const read = (db: Database.Database, p: string) => {
        const f = db.prepare('select content_hash from file where path = ?').get(p) as { content_hash: string | null } | undefined
        return f?.content_hash ? ctx.store.read(f.content_hash)?.toString('utf8') : undefined
      }
      const headSnap = { db: headDb, id: headRow!.id, ranges: diff.head }, baseSnap = { db: baseDb, id: baseRow!.id, ranges: diff.base }
      const depth = Number(input.depth ?? 1)
      const includeTests = input.include_tests === true, coverage = ctx.catalog.coverageImports(ctx.repo.id)
      // Test code changed by the diff is evidence for the rest, not a changed symbol of its own, unless asked for.
      const touched = changedSymbols(headSnap, baseSnap, diff, read)
      const done = touched.filter((c) => includeTests || !inTestCode(c.snap.db, c.sym, isTestCode))
        .map((c) => complete(c, { head: headSnap, base: baseSnap, depth, includeTests, isTest: isTestCode, read, readHash: (h) => ctx.store.read(h), maxDepth: ctx.limits.max_depth, include: input.include_inferred, coverage }))
      const all = done.map((d) => d.changed), stopped = done.reduce((n, d) => n + d.stopped, 0), unfollowed = [...new Set(done.flatMap((d) => d.unfollowed))].sort()
      const deps = all.flatMap((c) => c.dependents)
      const count = (s: string) => deps.filter((x) => x.status === s).length
      // covered is counted apart only when a coverage report is imported, so an answer without one is as before (FR2064).
      const totals = { changed_symbols: all.length, dependents: deps.length, changed: count('changed'), tested: count('tested'), ...(coverage.length ? { covered: count('covered') } : {}), neither: count('neither'), by_basis: byBasis(deps) }
      // Files the diff touches that a side's snapshot does not analyse are named, never dropped.
      const unanalysed = [...new Set([...[...diff.head.keys()].filter((p) => !indexed(headDb, p)), ...[...diff.base.keys()].filter((p) => !indexed(baseDb, p) && !diff.head.has(p))])].sort()
      const end = ctx.page.offset + ctx.limits.max_rows
      // A row whose symbol calls an affected symbol of an imported advisory carries their count (FR2164); none are read with no import.
      const advised = advisoryCounts(headDb, ctx.catalog.advisoryImports(ctx.repo.id))
      const tag = <T extends { id: string }>(x: T): T => advised.get(x.id) ? { ...x, advisories: advised.get(x.id)! } : x
      const page = all.slice(ctx.page.offset, end).map((c) => advised.size ? { ...tag(c), dependents: c.dependents.map(tag) } : c)
      if (ctx.diagram) {
        const lookup = (db: Database.Database) => db.prepare(
          'select a.type, a.resolution, a.origin, a.detail, s.stable_key as target_key from assertion a left join symbol s on s.id = a.target_id where a.id = ?')
        const baseHop = lookup(baseDb), headHop = lookup(headDb)
        for (const change of page) {
          const deleted = change.change === 'deleted'
          const snapshot = deleted ? baseSnap.id : headSnap.id
          for (const dependent of change.dependents) {
            for (const hop of dependent.chain) {
              const key = snapshot + ':' + hop.assertion_id
              if (!hop.assertion_id || ctx.diagram.completeness.has(key)) continue
              const a = (deleted ? baseHop : headHop).get(hop.assertion_id) as { type: string; resolution: string; origin: string; detail: string | null; target_key: string | null }
              const reverse = a.target_key && a.target_key === hop.key
              const type = reverse && a.type === 'implements' ? 'implemented by' : reverse && a.type === 'overrides' ? 'overridden by' : a.type
              ctx.diagram.completeness.set(key, { type, basis: basisOf(a)! })
            }
          }
        }
      }
      const duplicates = input.include_duplicates === true ? unchangedTwins(baseDb, ctx.store, new Set(touched.map((c) => c.sym.stable_key)), page) : undefined
      const co = input.include_cochanges === true ? cochangesOf(root, base, baseDb, diff) : null
      // The rules the diff edits or removes, once for the whole answer, so only its first page reads them (#606).
      const rules = input.include_rules === true && ctx.page.offset === 0 ? ruleChanges({ db: baseDb, generated: generatedPaths(baseDb) }, { db: headDb, generated: generatedPaths(headDb) }, ctx.store, diff, { deadline: ctx.started + ctx.limits.timeout_ms }) : null
      // Changed symbols no test reaches whose metric is at least the threshold, most first (FR2304).
      const threshold = input.threshold as { metric: Metric; min: number } | undefined
      const untested = all.filter((c) => c.change !== 'deleted' && c.status === 'neither'), values = threshold ? metricsOf(headDb, untested.map((c) => c.id)) : new Map<string, Metrics>()
      const over = threshold && { ...threshold, symbols: untested.flatMap((c) => { const value = values.get(c.id)?.[threshold.metric]; return typeof value === 'number' && value >= threshold.min ? [{ key: c.key, name: c.name, path: c.path, line: c.line, value }] : [] })
        .sort((a, b) => b.value - a.value || cmp(a.path, b.path) || a.line - b.line || cmp(a.name, b.name)) }
      return {
        data: { ...sides, pending: [], changed: page, totals, ...(duplicates ? { duplicates } : {}), ...(co ? { cochange: co.rows.slice(0, ctx.limits.max_rows) } : {}), ...(rules ? { rules: rules.rows.slice(0, ctx.limits.max_rows) } : {}), ...(over ? { over_threshold: { ...over, symbols: over.symbols.slice(0, ctx.limits.max_rows) } } : {}) },
        stop_reasons: all.length > end ? ['max_rows'] : [], more: all.length > end, shrink: 'changed',
        prune: duplicates ? (data) => {
          const visible = new Set((data.changed as Changed[]).map((row) => row.key))
          data.duplicates = duplicates.filter((group) => visible.has(group.changed_key))
        } : undefined,
        limitations: [
          ...(ctx.lean ? [summaryLine(totals)] : []),
          ...[baseRow!, headRow!].filter((row, i, rows) => row.id !== ctx.snapshot.id && rows.findIndex((x) => x.id === row.id) === i).flatMap((row) => partialLimitations(row.id === baseRow!.id ? baseDb : headDb, row.id)),
          ...inferredNotesFor(done),
          ...(stopped ? [`The test search stopped at the depth limit for ${stopped} row${stopped === 1 ? '' : 's'}; a row marked neither may have a test further away.`] : []),
          ...(unfollowed.length ? [`Calls through interfaces and base classes are not followed for ${unfollowed.join(', ')} code, so a row marked neither may have a test that reaches it by dispatch.`] : []),
          ...(unanalysed.length ? [`The diff touches ${unanalysed.length} file${unanalysed.length === 1 ? '' : 's'} no snapshot analyses, so their changes are not listed: ${unanalysed.slice(0, 20).join(', ')}${unanalysed.length > 20 ? ', ...' : ''}.`] : []),
          ...(ctx.catalog.workspaces().some((w) => w.members.includes(ctx.repo.id)) ? ['Dependents in the other repositories of this workspace are not searched.'] : []),
          ...(coverage.length ? ['Covered means no test reaches the dependent statically and the newest imported coverage report of its file that is not stale shows one of its lines executed; neither means not changed, not tested and not covered. proofmesh completeness --static-only counts covered as neither.'] : []),
          ...(ctx.lean ? [] : [
            'Symbols are matched by kind and qualified name, so a rename is one deleted symbol and one added; an edit of only whitespace or comments inside a symbol counts as modified.',
            'Tested means a test executes it by a call, a chain of calls or dispatch, as find_tests finds it; test code is recognised by file convention, project naming and symbol roles.',
          ]),
          ...(co?.notes ?? []),
          ...(rules ? [
            `rules lists the ${rules.total} business-rule candidate${rules.total === 1 ? '' : 's'} (find_rules) of the base snapshot whose enforcing lines the diff edits (head holds the same rule) or removes, every one inferred from the shape of the code and never run${rules.total > ctx.limits.max_rows ? `, the first ${ctx.limits.max_rows} shown` : ''}; a rule the diff adds is not listed, and test code and generated files are left out.`,
            ...(rules.stopped ? [`The rule scan stopped at timeout_ms ${ctx.limits.timeout_ms}; rules in the files not read are not listed.`] : []),
            ...(rules.skipped.too_large + rules.skipped.over_budget ? [`${rules.skipped.too_large + rules.skipped.over_budget} changed file${rules.skipped.too_large + rules.skipped.over_budget === 1 ? ' was' : 's were'} too large to read for rules.`] : []),
          ] : []),
          ...(over ? [hasMetrics(headDb) ? `over_threshold lists the ${over.symbols.length} added or modified symbol${over.symbols.length === 1 ? '' : 's'} no test reaches with ${over.metric} at least ${over.min}${over.symbols.length > ctx.limits.max_rows ? `, the first ${ctx.limits.max_rows} shown` : ''}; a symbol whose metric is not_available is never listed.` : METRICS_BEFORE] : []),
        ],
        lean: (data) => [...completenessRows(data.changed as Changed[]), ...((data.duplicates as typeof duplicates) ?? []).flatMap((g) => g.symbols.map((s) => leanRow(s.name, s.path, s.line, ['unchanged_twin', `of=${quote(g.changed_key)}`]))), ...((data.cochange as CochangeRow[] | undefined) ?? []).map((c) => `cochange ${leanPartner(c)} ${c.status} (with ${quote(c.of)})`), ...((data.over_threshold as typeof over)?.symbols ?? []).map((x) => leanRow(x.name, x.path, x.line, ['over_threshold', `${over!.metric}=${x.value}`])), ...((data.rules as RuleChange[] | undefined) ?? []).map((x) => leanRow(x.symbol ? leanName({ ...x.symbol, path: x.path }) : null, x.path, x.line, ['rule', x.change, x.kind, x.enforcement, quote(visible(x.text)), 'inferred']))],
      }
    } finally {
      for (const db of new Set([baseDb, headDb])) if (db !== ctx.db) db.close()
    }
  },

  get_context_map(ctx, input) {
    const focus = input.focus as { paths?: string[]; symbols?: string[]; base?: string; head?: string }
    const ids: string[] = [], changed = new Set<string>(), limitations: string[] = []
    for (const p of focus.paths ?? []) {
      try { ids.push(fileAt(ctx, p).id) } catch (e) {
        // A file no adapter analyses has an empty map, and the answer says why (FR923).
        if (!(e instanceof ProofmeshError) || e.details.detail !== 'path_not_indexed' || e.details.disposition === 'not found') throw e
        limitations.push(`${String(e.details.path)} is ${String(e.details.disposition)} in snapshot ${ctx.snapshot.id}, so it has no declarations to map.`)
      }
    }
    for (const name of focus.symbols ?? []) ids.push(...symbolsNamed(ctx.db, name))
    if (focus.base !== undefined) {
      const root = ctx.repo.root
      const commit = (rev: string) => {
        const g = gitInfo(root, rev)
        if (!g.commit) throw new ProofmeshError('INVALID_ARGUMENT', g.available ? `${rev} names no commit in ${ctx.repo.name}` : `${root} is not the top of a git working tree, so it has no commits`, { detail: 'unknown_commit', rev })
        return g.commit
      }
      const base = commit(focus.base), head = focus.head === undefined ? null : commit(focus.head)
      const text = (p: string) => { const f = ctx.db.prepare('select content_hash from file where path = ?').get(p) as { content_hash: string | null } | undefined; return f?.content_hash ? ctx.store.read(f.content_hash)?.toString('utf8') : undefined }
      // The changed lines are placed on this snapshot's declarations: the declarations of head, or of the working tree with no head.
      const diff = diffLines(root, base, head)
      // A declaration that only lost lines has none on the head side: the head line at its gap places it.
      // shortcut: a gap at a declaration's first or last line can fall on its neighbour; read the base side's declarations if that misleads.
      const lines = new Map(diff.head)
      for (const [p, rs] of diff.gaps) lines.set(p, [...(lines.get(p) ?? []), ...rs])
      for (const s of touched(ctx.db, lines, text)) { ids.push(s.id); changed.add(s.id) }
      const snapCommit = (JSON.parse((ctx.db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string }).commit
      if (head ? snapCommit !== head : !treeFreshness(ctx.db, ctx.dataDir, root).current) limitations.push(`Snapshot ${ctx.snapshot.id} is not of ${head ?? 'the working tree'}, so changed lines may fall on other declarations than they changed; index ${head ? 'that commit' : 'again'} first.`)
      if (!changed.size) limitations.push(`The diff from ${focus.base} changes no declaration this snapshot holds.`)
    }
    if (!ids.length && !limitations.length) throw new ProofmeshError('INVALID_ARGUMENT', 'focus names nothing: give paths, symbols, or base')
    const rows = contextMap(ctx.db, ids, changed, Number(input.max_depth ?? CONTEXT_DEPTH))
    const end = ctx.page.offset + ctx.limits.max_rows
    const page = rows.slice(ctx.page.offset, end)
    const docs = input.include === 'doc' ? summaries(ctx.db, page.map((r) => r.id)) : new Map<string, string>()
    return {
      data: { rows: page.map(({ direction: _d, weight: _w, inferred, ...r }) => ({ ...r, ...(inferred ? { basis: 'inferred' } : {}), ...(docs.has(r.id) ? { summary: docs.get(r.id)! } : {}) })), totals: { rows: rows.length } },
      stop_reasons: rows.length > end ? ['max_rows'] : [], more: rows.length > end, shrink: 'rows', keep: 1, limitations,
      lean: (data) => (data.rows as Array<{ name: string; path: string; line: number; relation: string; depth: number; basis?: string; summary?: string }>).map((r) => leanRow(r.name, r.path, r.line, [r.relation, `depth=${r.depth}`, ...(r.basis ? ['inferred'] : []), ...(r.summary ? [`doc=${quote(r.summary)}`] : [])])),
    }
  },

  get_symbols_at(ctx, input) {
    const all = input.locations as string[]
    if (all.length > MAX_LOCATIONS) throw new ProofmeshError('INVALID_ARGUMENT', `get_symbols_at takes at most ${MAX_LOCATIONS} locations per call; ${all.length} were given`, { detail: 'too_many_locations', limit: MAX_LOCATIONS })
    // max_rows or max_bytes may answer fewer than were asked: the cursor continues with the rest, in order.
    const end = ctx.page.offset + ctx.limits.max_rows, asked = all.slice(ctx.page.offset, end)
    type At = { id: string; kind: string; name: string; qualified_name: string; stable_key: string; path: string; start_line: number; end_line: number; extractor: string }
    const files = new Map<string, At[]>()
    const column = asked.some(location => /:\d+:\d+$/.test(location))
    const results = asked.map((location) => {
      const at = locate(ctx, location)
      if ('failed' in at) return { location, symbol: null, ...at.failed }
      const { file, line } = at
      let syms = files.get(file.id)
      if (!syms) files.set(file.id, syms = ctx.db.prepare('select s.id, s.kind, s.name, s.qualified_name, s.stable_key, f.path, s.start_line, s.end_line, ev.extractor from symbol s join file f on f.id = s.file_id join evidence ev on ev.id = s.evidence_id where s.file_id = ?').all(file.id) as At[])
      if (!syms.length) return { location, symbol: null, reason: 'no_symbol' }
      if (line < 1 || line > Math.max(...syms.map((s) => s.end_line))) return { location, symbol: null, error: { code: 'line_out_of_range', message: `${file.path} has no line ${line}` } }
      const hit = innermost(syms.filter((s) => s.kind !== 'module'), line) ?? syms.find((s) => s.kind === 'module')
      if (!hit) return { location, symbol: null, reason: 'no_symbol' }
      const { extractor, ...rest } = hit
      return { location, symbol: { ...rest, tier: extractor === 'scip' ? 'scip' : extractor === 'syntax' ? 'syntax' : 'precise' } }
    })
    return {
      data: { results }, stop_reasons: all.length > end ? ['max_rows'] : [], more: all.length > end, shrink: 'results',
      limitations: column ? ['A location with a column is answered by its line only.'] : [],
      lean: (data) => (data.results as typeof results).map((r) => {
        const s = r.symbol as { kind: string; name: string; qualified_name: string; path: string; start_line: number } | null
        const reason = 'error' in r ? r.error!.code : 'reason' in r ? r.reason : undefined
        return `${quote(r.location)} ${s ? symbolRow(s as never) : `- ${reason}`}`
      }),
    }
  },

  get_definitions_at(ctx, input) {
    const all = input.locations as string[], name = input.name as string | undefined
    if (all.length > MAX_LOCATIONS) throw new ProofmeshError('INVALID_ARGUMENT', `get_definitions_at takes at most ${MAX_LOCATIONS} locations per call; ${all.length} were given`, { detail: 'too_many_locations', limit: MAX_LOCATIONS })
    const end = ctx.page.offset + ctx.limits.max_rows, asked = all.slice(ctx.page.offset, end)
    const defs = new Definitions(ctx.db, ctx.store), changed = new Map<string, boolean>()
    const adapters = JSON.parse(ctx.db.prepare("select value from meta where key = 'adapters'").pluck().get() as string ?? '[]') as Array<{ id: string; protocol_version: string }>
    const firstSiteOnly = adapters.filter(a => ['typescript', 'python', 'csharp'].includes(a.id) && /^1\.[012]$/.test(a.protocol_version))
    const lookup = (location: string) => {
      const at = locate(ctx, location)
      if ('failed' in at) return { location, sites: [], ...at.failed }
      const { line } = at
      const stored = ctx.db.prepare('select content_hash as hash, size from file where id = ?').get(at.file.id) as { hash: string; size: number }
      const file = { ...at.file, ...stored }
      const lines = defs.lines(file.hash)
      if (lines === undefined) return { location, sites: [], reason: 'source_unavailable' as const }
      if (line < 1 || line > lines) return { location, sites: [], error: { code: 'line_out_of_range', message: `${file.path} has no line ${line}` } }
      if (!changed.has(file.path)) {
        changed.set(file.path, !matchesSnapshot(path.join(ctx.repo.root, file.path), file))
      }
      const sites = defs.at(file, line, at.column, name)
      return sites.length ? { location, sites } : { location, sites, reason: 'no_name_at_position' as const }
    }
    const results: ReturnType<typeof lookup>[] = []
    for (const location of asked) {
      if (results.length && Date.now() - ctx.started >= ctx.limits.timeout_ms) break
      results.push(lookup(location))
    }
    const more = ctx.page.offset + results.length < all.length
    const stale = [...changed].filter(([, c]) => c).map(([p]) => p)
    return {
      data: { results }, evidence_ids: [...new Set(results.flatMap(r => r.sites.flatMap(site => site.evidence_ids)))],
      stop_reasons: results.length < asked.length ? ['timeout'] : more ? ['max_rows'] : [], more, shrink: 'results',
      limitations: [
        ...stale.map((p) => `${p} changed since snapshot ${ctx.snapshot.id}, so its lines and columns are the snapshot's; index again to answer the working tree.`),
        ...firstSiteOnly.map(a => `The ${a.id} adapter in this snapshot retained only the first evidence site of folded references. A later use queried at a location with no navigation site requires reindexing.`),
        'Definitions cover the relationships and identifier spans captured in this snapshot. Uses without captured navigation evidence have no navigation site. Reindex older TypeScript snapshots to include local bindings.',
      ],
      lean: (data) => (data.results as typeof results).flatMap((r) => {
        if (!r.sites.length) return [`${quote(r.location)} - ${'error' in r ? r.error.code : r.reason}`]
        const [p] = r.location.split(/:(?=\d+(?::\d+)?$)/)
        return r.sites.flatMap((s) => {
          const head = `${quote(`${p}:${s.line}:${s.column}`)} ${quote(s.name)}`, tags = [...s.relationships, ...(s.basis === 'inferred' ? ['inferred'] : [])]
          if (s.target) return [`${head} ${leanRow(leanName(s.target), s.target.path, s.target.line, [s.target.kind, ...tags])}`]
          if (s.external) return [`${head} ${leanRow(`${s.external.module}:${s.external.name}`, null, null, ['external', ...tags])}`]
          if (s.candidates?.length) return s.candidates.map((c) => `${head} ${leanRow(leanName(c), c.path, c.line, [c.kind, s.resolution, ...tags])}`)
          return [`${head} - ${s.resolution}:${s.reason}`]
        })
      }),
    }
  },

  get_job(ctx, input) {
    const job = ctx.catalog.job(String(input.job_id))
    if (!job || job.repository_id !== ctx.repo.id) throw new ProofmeshError('NOT_FOUND', `no index job ${String(input.job_id)} for this repository`)
    return { data: { job }, limitations: job.state === 'interrupted' ? ['The process running this job stopped before finishing; request a new index.'] : [] }
  },

  plan_rename(ctx, input) {
    if (input.subject_id === undefined) throw new ProofmeshError('INVALID_ARGUMENT', 'give subject_id or key')
    const id = String(input.subject_id)
    if (!ctx.db.prepare("select 1 from symbol where id = ? and kind <> 'module'").get(id)) throw new ProofmeshError('NOT_FOUND', `${id} is no symbol of snapshot ${ctx.snapshot.id}; plan_rename takes a symbol, not a file`)
    const p = planRename(ctx.db, ctx.store, id, ctx.started + ctx.limits.timeout_ms)
    const s = p.subject, newName = String(input.new_name)
    const row = (x: typeof s) => ({ id: x.id, key: x.key, name: x.name, kind: x.kind, path: x.path, line: p.declared.get(x.id) ?? x.start_line })
    // A name the new one would collide with: a symbol of that name in the container of the subject or of a member renamed with it,
    // or at the top of the same file.
    const named = ctx.db.prepare('select f.path, s.start_line as line, s.kind from symbol s join file f on f.id = s.file_id where s.qualified_name = ? order by f.path, s.start_line')
    const clash = [s, ...p.group].flatMap((m) => named.all(`${m.qualified_name.slice(0, (m.qualified_name.includes('.') ? m.qualified_name.lastIndexOf('.') : m.qualified_name.indexOf(':')) + 1)}${newName}`) as Array<{ path: string; line: number; kind: string }>)
    const entry = publicEntry(ctx.db, ctx.store, [...(p.exported ? [s.path] : []), ...p.carriers])
    // FR985: with include_workspace, the sites in the other repositories of this repository's workspaces that reach it through a package
    // it builds, from the sealed link file (FR902), each with its repository; observed when the installed version is the built one.
    const across = input.include_workspace === true
      ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, (w) => ({ linked: w.header.some((h) => h.link_file_id), limitations: w.limitations, rows: w.inbound([s.id, ...p.group.map((g) => g.id)], ['calls', 'references', 'inherits', 'implements']) }))
      : null
    for (const r of across?.rows ?? []) p.sites.push({ path: r.site.path, line: r.site.start_line, kind: r.type === 'calls' ? 'call' : 'reference', basis: r.basis === 'observed' ? 'observed' : 'inferred', key: r.target === s.id ? s.key : p.group.find((g) => g.id === r.target)?.key ?? s.key, repository: r.repository })
    const observed = p.sites.filter((x) => x.basis === 'observed').length
    const sites = p.sites.slice(0, ctx.limits.max_rows)
    return {
      data: {
        subject: row(s), new_name: newName, sites, must_rename_together: p.group.map((g) => ({ ...row(g), relationship: g.relationship })),
        possibly_affected: p.possibly.slice(0, ctx.limits.max_rows),
        counts: { observed, inferred: p.sites.length - observed, must_rename_together: p.group.length, possibly_affected: p.possibly.length },
      },
      stop_reasons: [...(p.sites.length > sites.length || p.possibly.length > ctx.limits.max_rows ? ['max_rows' as const] : []), ...(p.stopped ? ['timeout' as const] : [])],
      shrink: ['possibly_affected', 'sites'],
      limitations: [
        'A plan only: no file is changed. An observed site is one the compiler or the syntax bound to the symbol; an inferred site is a seam a rule or a string binds by name (route, rpc, graphql, ffi, di_key, serialised_key, doc_mention) and needs review before it is changed.',
        ...(p.possibly.length ? [`${p.possibly.length} call${p.possibly.length === 1 ? '' : 's'} that did not resolve, or resolved to several candidates, might reach ${s.name}; they are listed under possibly_affected, not as sites.`] : []),
        ...(entry && !across?.linked ? ['public export: consumers outside this repository are not listed', `${s.name} is exported from ${entry}, a public entry of its package; with include_workspace, a linked workspace's other repositories that call or name it are listed too.`] : []),
        ...(entry && across?.linked ? [`${s.name} is exported from ${entry}; the sites listed with a repository are its calls and references in this repository's workspaces, from their sealed link file. Their import specifiers are not listed, nor any consumer outside the workspaces.`] : []),
        ...(across?.limitations ?? []),
        ...(clash.length ? [`${newName} already names ${clash.map((c) => `a ${c.kind} at ${c.path}:${c.line}`).join(', ')} in the same scope.`] : []),
        ...(p.stopped ? ['The scan of string literals stopped at the time limit; string seams in later files are not listed.'] : []),
      ],
    }
  },

  plan_move(ctx, input) {
    const to = String(input.to_path)
    if (path.posix.isAbsolute(to) || to.includes('\\') || path.posix.normalize(to) !== to || to === '..' || to.startsWith('../')) throw new ProofmeshError('INVALID_ARGUMENT', `to_path ${to} must be a repository-relative path, written with / and normalized`, { detail: 'path_outside_repository', path: to })
    const one = (id: string) => ctx.db.prepare('select s.id, s.name, s.kind, s.file_id, s.start_byte, s.end_byte, s.start_line, s.stable_key as key, f.path from symbol s join file f on f.id = s.file_id where s.id = ?').get(id) as { id: string; name: string; kind: string; file_id: string; start_byte: number; end_byte: number; start_line: number; key: string; path: string } | undefined
    if (input.path === undefined && input.subject_id === undefined) throw new ProofmeshError('INVALID_ARGUMENT', 'give path for a file, or subject_id or key for a symbol')
    if (input.path !== undefined && input.subject_id !== undefined) throw new ProofmeshError('INVALID_ARGUMENT', 'give path or subject_id, not both')
    const sym = input.subject_id !== undefined ? one(String(input.subject_id)) : undefined
    if (input.subject_id !== undefined && (!sym || /^(module|method|property|field|constructor|parameter)$/.test(sym.kind))) throw new ProofmeshError('INVALID_ARGUMENT', `${String(input.subject_id)} is no top-level symbol of snapshot ${ctx.snapshot.id}; plan_move moves a file, or a top-level symbol to another file`)
    const file = sym ? { id: sym.file_id, path: sym.path } : fileAt(ctx, String(input.path))
    if (!sym && ctx.db.prepare('select 1 from file where path = ?').get(to)) throw new ProofmeshError('INVALID_ARGUMENT', `${to} already exists; a file moves to a path no file has`, { detail: 'path_exists', path: to })
    if (sym && to === sym.path) throw new ProofmeshError('INVALID_ARGUMENT', `${sym.name} is already in ${to}`)
    const p = planMove(ctx.db, ctx.store, { fileId: file.id, path: file.path, ...(sym ? { symbol: sym } : {}) }, to, ctx.started + ctx.limits.timeout_ms)
    const entry = publicEntry(ctx.db, ctx.store, [file.path, ...p.carriers])
    const observed = p.sites.filter((x) => x.basis === 'observed').length, unspelled = p.sites.filter((x) => x.specifier !== undefined && x.new_specifier === undefined).length
    const sites = p.sites.slice(0, ctx.limits.max_rows)
    return {
      data: { subject: sym ? { kind: sym.kind, id: sym.id, key: sym.key, name: sym.name, path: sym.path, line: sym.start_line } : { kind: 'file', path: file.path }, to_path: to, sites, counts: { observed, inferred: p.sites.length - observed } },
      stop_reasons: [...(p.sites.length > sites.length ? ['max_rows' as const] : []), ...(p.stopped ? ['timeout' as const] : [])], shrink: 'sites',
      limitations: [
        'A plan only: no file is changed. An observed site is an import, a re-export or a use the snapshot resolved; an inferred site is a string or a doc mention that names the path (seam path or doc_mention) and needs review before it is changed. Apply each new_specifier at its line, then move the code.',
        ...(sym ? [`A dependency declared in ${sym.path} must be exported from it for ${to} to import it, and imports of packages ${sym.name} uses are not listed: carry them over. A namespace import of ${sym.path} (import * as m) that reaches ${sym.name} is not listed.`] : []),
        ...(unspelled ? [`${unspelled} specifier${unspelled === 1 ? ' is' : 's are'} written through a path alias, a package name or a relative Python import, which the plan does not rewrite: change ${unspelled === 1 ? 'it' : 'them'} by hand.`] : []),
        ...(entry ? ['public export: consumers outside this repository are not listed', `${file.path} is exported from ${entry}, a public entry of its package; a consumer that imports it by a deep path breaks too.`] : []),
        ...(p.stopped ? ['The scan of string literals stopped at the time limit; path seams in later files are not listed.'] : []),
      ],
    }
  },

  find_stale_mentions(ctx, input) {
    const prefix = String(input.path_prefix ?? '')
    const meta = ctx.db.prepare("select value from meta where key = 'doc_links'").get() as { value: string } | undefined
    const all = (meta ? (JSON.parse(meta.value) as { stale: Array<{ path: string }> }).stale : []).filter((m) => m.path.startsWith(prefix))
    return {
      data: { mentions: all.slice(0, ctx.limits.max_rows), total: all.length }, stop_reasons: all.length > ctx.limits.max_rows ? ['max_rows'] : [], shrink: 'mentions',
      limitations: [
        'A mention is a Markdown doc\'s inline code or link matched to code by name, never proved, so every one is inferred. It is stale when it resolved in an earlier snapshot and names nothing now: renamed, moved or moved_renamed when one removed and one added symbol share a body hash, as compare_snapshots pairs them, else deleted. It stays listed until the doc is changed to name real code.',
        ...(meta ? [] : ['This snapshot was sealed before doc mentions were recorded (format 0.12); index again to find them.']),
      ],
    }
  },

  compare_snapshots(ctx, input) {
    const base = ctx.catalog.snapshot(String(input.base_snapshot_id))
    if (!base || base.repository_id !== ctx.repo.id) throw new ProofmeshError('INVALID_ARGUMENT', 'base_snapshot_id must name a snapshot of the same repository', { detail: 'base_not_in_repository' })
    // The base is attached as a second sealed file, read only, like the head (D03).
    const db = openSnapshot(ctx.catalog, base)
    try {
      const r = compare(db, ctx.db, { base: { id: base.id, published_at: base.published_at! }, head: { id: ctx.snapshot.id, published_at: ctx.snapshot.published_at! } }, ctx.limits.max_rows)
      // Each side's rows are tagged from the snapshot they came from: removed ones from the base, added and changed ones from the head.
      const [was, now] = [generatedPaths(db), generatedPaths(ctx.db)]
      const { symbols, files } = r.data as { symbols: { added: unknown; removed: unknown; changed: unknown; paired: Array<{ base: unknown; head: unknown }>; ambiguous: Array<{ removed: unknown; added: unknown }> }; files: { disposition_changes: Array<{ path: string; generated?: boolean }> } }
      markGenerated(symbols.removed, was); markGenerated(symbols.added, now); markGenerated(symbols.changed, now)
      for (const p of symbols.paired) { markGenerated(p.base, was); markGenerated(p.head, now) }
      for (const a of symbols.ambiguous) { markGenerated(a.removed, was); markGenerated(a.added, now) }
      const inHead = (p: string) => !!ctx.db.prepare('select 1 from file where path = ?').get(p)
      for (const c of files.disposition_changes) if ((inHead(c.path) ? now : was).has(c.path)) c.generated = true
      return { data: r.data, stop_reasons: r.truncated ? ['max_rows'] : [], shrink: ['symbols.changed', 'symbols.added', 'symbols.removed', 'symbols.paired', 'symbols.ambiguous', 'files.changed', 'files.added', 'files.removed', 'files.disposition_changes'], limitations: [...partialLimitations(db, base.id), 'Symbols are matched by kind and qualified name; a removed and an added symbol that match by body hash are paired instead.', ...r.limitations] }
    } finally {
      db.close()
    }
  },

  list_queries(ctx, input) {
    const limit = Math.min(Number(input.limit ?? 50), ctx.limits.max_rows)
    const tools = toolCatalog()
    const all = ctx.catalog.queryRecords({ repository_id: ctx.repo.id, tool: input.tool as string | undefined, limit: limit + 1 })
    const records = all.slice(0, limit)
    return { data: { tools, contract: CONTRACT, records }, stop_reasons: all.length > limit ? ['max_rows'] : [], limitations: ['Records hold the hash of each query input, never its text or its result.', PROFILES_NOTE] }
  },

  query_graph(ctx, input) {
    // Parsed and checked before anything runs: a write, a procedure or an unbounded path is refused here (FR961, FR962).
    const q = parseGraphQuery(String(input.query), (input.params ?? {}) as Record<string, Param>, ctx.limits.max_depth)
    const r = runGraphQuery(ctx.db, q, { maxRows: ctx.limits.max_rows, deadline: ctx.started + ctx.limits.timeout_ms })
    const git = JSON.parse((ctx.db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string }
    return {
      data: { columns: r.columns, rows: r.rows }, evidence_ids: r.evidence.sort(byKey((i) => evidenceKey(ctx.db, i))),
      stop_reasons: r.stop ? [r.stop] : [], shrink: 'rows', header: `commit ${git.commit?.slice(0, 12) ?? 'none'}`,
      limitations: [
        'Relationships here are those the snapshot resolved, with no dispatch through an interface or base member; a variable-length pattern reaches each node once, at its shortest distance. The typed tools add dispatch, candidates and boundaries.',
        // Lean shows no completion block, so the limit that stopped the query is named here (FR963).
        ...(r.stop ? [`Stopped at ${r.stop === 'timeout' ? `timeout_ms ${ctx.limits.timeout_ms}` : `max_rows ${ctx.limits.max_rows}`}; the rows are those found before it.`] : []),
        ...(r.aggregateCut ? [`count and collect covered only the first ${ctx.limits.max_rows} rows.`] : []),
      ],
      lean: (data) => (data.rows as QueryRow[]).flatMap((row) => leanQueryRows(data.columns as string[], row)),
    }
  },

  get_findings(ctx, input) {
    const ids = new Set((input.subject_ids as string[] | undefined) ?? [])
    for (const id of ids) if (!ctx.db.prepare('select 1 from symbol where id = ?').get(id)) throw new ProofmeshError('NOT_FOUND', `symbol ${id} is not in snapshot ${ctx.snapshot.id}`)
    const paths = new Set(((input.paths as string[] | undefined) ?? []).map((p) => fileAt(ctx, p).path))
    const imports = ctx.catalog.sarifImports(ctx.repo.id)
    // Proofmesh's own findings sit among the imported ones: migration safety (#611) read from the folded migrations, and N+1 and unbounded queries (#613).
    const migration = migrationFindings(ctx.db, ctx.store, ctx.catalog, ctx.repo.id)
    const own = queryPatterns(ctx.db, ctx.store, ctx.catalog, ctx.repo.id, { maxDepth: ctx.limits.max_depth }).map(patternFinding)
    const personal = piiFindings(ctx.db, ctx.store, ctx.catalog, ctx.repo.id, ctx.snapshot.id, loadPiiRules(ctx.repo.root, ctx.repo.name), ctx.limits.max_depth, ctx.limits.max_rows)
    const transactional = transactionFindings(transactionBoundaries(ctx.db, ctx.store, { maxDepth: ctx.limits.max_depth }))
    const all = [...attachFindings(ctx.db, imports), ...migration.findings, ...own, ...personal, ...transactional]
      .filter((f) => (!ids.size && !paths.size) || paths.has(f.path) || (f.symbol !== null && ids.has(f.symbol.id)))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || (a.line ?? 0) - (b.line ?? 0) || (a.import < b.import ? -1 : a.import > b.import ? 1 : 0))
    const stale = all.filter((f) => f.stale).length
    const findings = findingDetails(ctx.db, ctx.store, imports, all.slice(0, ctx.limits.max_rows) as Attached[], input.flow_steps as number | undefined)
    return {
      data: { findings, imports: imports.map((i) => ({ name: i.name, tools: i.tools, findings: i.findings.length, unattached: i.unattached.length, added_at: i.added_at })), total: all.length },
      stop_reasons: all.length > ctx.limits.max_rows ? ['max_rows'] : [], shrink: ['findings[].code_flow.steps', 'findings'],
      prune: (data) => {
        for (const row of data.findings as typeof findings) if ('code_flow' in row) row.code_flow.truncated = row.code_flow.steps.length < row.code_flow.total_steps
      },
      limitations: [
        ...(own.length ? ['Findings from import proofmesh are Proofmesh\'s own, not SARIF: static ones (evidence inferred) read a loop or a missing take or limit from source by pattern, in TypeORM code an endpoint or job reaches through resolved calls; observed ones are five or more sequential spans of one statement under one parent span in an imported trace. verdict says which side saw the site; neither proves the other absent.'] : []),
        imports.length ? 'Findings are what the analysers named in each SARIF file reported when it was produced; Proofmesh runs no analyser and checks none of them.' : 'No SARIF file is imported for this repository; proofmesh sarif add <repository> <file.sarif> imports one.',
        ...(personal.length ? [`Findings of rule pii_exposure are Proofmesh's own (tool "proofmesh pii", import "proofmesh"): one per endpoint and table that reads a tagged column. ${PII_NOTE}`] : []),
        ...(transactional.length ? ['Findings of tool "proofmesh transactions" are Proofmesh\'s own and import "proofmesh" (evidence inferred): transaction_boundary marks a function that opens a transaction (an ORM unit of work, a transaction callback, a begin and its commit, an explicit BEGIN, a @Transactional decorator or attribute), found in source by pattern; external_call_in_transaction is an outbound HTTP, message or service fact whose site lies in that transaction\'s scope, or that a resolved call in the scope reaches (transaction.call.via names the callees). A save alone is a unit of work with nothing inside it, and a class-level decorator is not read.'] : []),
        ...(migration.findings.length ? [`Findings of tool "proofmesh migration-safety" are Proofmesh's own and import "proofmesh". ${MIGRATION_NOTE}`] : []),
        ...migration.unavailable.map((w) => `The link file of workspace ${w} could not be opened, so its shared tables are not weighed in the migration safety findings.`),
        ...(stale ? [`${stale} finding${stale === 1 ? ' is' : 's are'} in a file changed since its SARIF file was imported, so ${stale === 1 ? 'its line' : 'their lines'} may have moved (stale: sarif_stale:<name>); import a new SARIF file to refresh ${stale === 1 ? 'it' : 'them'}.`] : []),
        ...imports.filter((i) => i.unattached.length).map((i) => {
          const by = new Map<string, number>()
          for (const u of i.unattached) by.set(u.reason, (by.get(u.reason) ?? 0) + 1)
          return `${i.unattached.length} result${i.unattached.length === 1 ? '' : 's'} of SARIF file ${i.name} ${i.unattached.length === 1 ? 'was' : 'were'} not attached: ${[...by].map(([r, n]) => `${n} ${r}`).join(', ')}; proofmesh sarif add printed each.`
        }),
      ],
    }
  },

  get_advisories(ctx, input) {
    const imports = ctx.catalog.advisoryImports(ctx.repo.id), status = input.status as string[] | undefined, pkg = input.package as string | undefined
    const stale = new Map(imports.map((i) => [i.name, staleFiles(ctx.db, ctx.repo.root, i)]))
    const all = classifyAdvisories(ctx.db, imports).filter((r) => (!status || status.includes(r.class)) && (pkg === undefined || r.package.name === pkg))
    const listed = all.filter((r) => r.class !== 'not_affected'), apart = all.filter((r) => r.class === 'not_affected'), max = ctx.limits.max_rows
    // The shortest path from an entry point to a resolved call of an affected symbol, as find_entry_points traces one (FR2163).
    const roots = listed.slice(0, max).some((r) => r.class === 'reachable') ? findEntryPoints(ctx.db, ctx.store, { includeTests: false, includeGenerated: false, isTest: isTestPath }) : []
    const qn = (id: string) => (ctx.db.prepare('select qualified_name from symbol where id = ?').get(id) as { qualified_name: string } | undefined)?.qualified_name ?? id
    const traced = new Map<string, ReturnType<typeof entryWitnesses>['hits']>(), stops = new Set<'max_depth' | 'max_rows' | 'timeout'>()
    const pathOf = (calls: AdvisoryRow['calls']) => {
      let best: { entry: Record<string, unknown>; hops: Array<Record<string, unknown>> } | null = null
      for (const { caller, site } of calls.filter((c) => c.site.basis === 'observed')) {
        if (!traced.has(caller)) {
          const w = entryWitnesses(ctx, roots, caller, false)
          for (const s of w.stops) stops.add(s)
          traced.set(caller, w.hits)
        }
        for (const hit of traced.get(caller)!) {
          const w = hit.witnesses[0]!
          if (best && best.hops.length <= w.length + 1) continue
          best = {
            entry: { reason: hit.reason, name: hit.name ?? hit.path, path: hit.path, line: hit.line },
            hops: [...w.map((h) => ({ from: qn(h.from), to: qn(h.to), type: h.type, path: h.path, line: h.line, basis: h.basis })), { from: qn(caller), to: site.name, type: 'calls', path: site.path, line: site.line, basis: 'observed' }],
          }
        }
      }
      return best
    }
    const row = ({ calls, ...r }: AdvisoryRow) => {
      const path = r.class === 'reachable' ? pathOf(calls) : null
      return { ...r, notes: r.class === 'reachable' && !path ? [...r.notes, 'no_path_from_entry_point'] : r.notes, path, stale: stale.get(r.import)!.length ? `advisories_stale:${r.import}` : null }
    }
    const count = (c: string) => all.filter((r) => r.class === c).length, answered = listed.slice(0, max).map(row)
    return {
      data: {
        advisories: answered, not_affected: apart.slice(0, max).map(row),
        imports: imports.map((i) => ({ name: i.name, path: i.path, advisories: i.advisories.length, lockfiles: i.lockfiles.map((l) => l.path), changed: stale.get(i.name)!, added_by: i.added_by, added_at: i.added_at })),
        totals: Object.fromEntries(ADVISORY_CLASSES.map((c) => [c, count(c)])),
      },
      stop_reasons: [...stops, ...(listed.length > max || apart.length > max ? ['max_rows' as const] : [])], shrink: ['not_affected', 'advisories'],
      limitations: imports.length ? [
        'The advisories are what the imported files say: Proofmesh downloads nothing, holds no vulnerability database, and adds no severity or fix advice.',
        'Only reachable is evidence: a call of an affected symbol that resolved, with the shortest resolved path from an entry point to it. No other class says the vulnerable code cannot run; reflection, dynamic imports and calls Proofmesh did not resolve are not seen, and possibly_reachable matches a call by the name it calls (inferred).',
        ...(count('transitive_only') ? ['Proofmesh does not see calls inside dependencies, so a transitive_only package may be called by the dependencies that bring it (via).'] : []),
        ...(all.some((r) => r.notes.includes('version_not_compared')) ? ['A row noted version_not_compared names a package whose installed version was not compared with the advisory\'s ranges: npm versions are read from package-lock.json (lockfileVersion 2 or 3) at import, Go versions from go.mod, and only SEMVER and ECOSYSTEM ranges and listed versions are compared.'] : []),
        ...(count('ecosystem_not_read') ? ['Advisories for ecosystems other than npm and Go are ecosystem_not_read: Proofmesh reads no manifest versions for them.'] : []),
        ...imports.filter((i) => stale.get(i.name)!.length).map((i) => `Advisory file ${i.name} is stale (advisories_stale:${i.name}): ${stale.get(i.name)!.join(', ')} changed since it was imported, so versions and dependencies may differ; import it again to refresh it.`),
      ] : ['No advisory file is imported for this repository; proofmesh advisories add <repository> <file> imports one.'],
    }
  },

  find_clusters(ctx, input) {
    if (input.subject_id && input.path) throw new ProofmeshError('INVALID_ARGUMENT', 'give subject_id or path')
    let dir: string[] | undefined
    let path: string | undefined
    if (input.path !== undefined) {
      try { path = fileAt(ctx, String(input.path)).path } catch (e) {
        // A directory is the clusters of the indexed files under it (#1099).
        if (!(e instanceof ProofmeshError) || e.details.detail !== 'path_not_indexed' || e.details.disposition !== 'not found') throw e
        const prefix = `${String(e.details.path).replace(/\/+$/, '')}/`
        dir = (ctx.db.prepare("select path from file where disposition = 'indexed' and substr(path, 1, ?) = ?").all(prefix.length, prefix) as Array<{ path: string }>).map((r) => r.path)
        if (!dir.length) throw e
      }
    }
    if (input.subject_id) {
      const row = ctx.db.prepare(`select path from file where disposition='indexed' and id=coalesce((select file_id from symbol where id=?),?)`).get(input.subject_id, input.subject_id) as { path: string } | undefined
      if (!row) throw new ProofmeshError('NOT_FOUND', 'subject has no indexed file in this snapshot')
      path = row.path
    }
    const result = fileClusters(ctx.db, ctx.snapshot.id, input)
    const cluster = path === undefined ? undefined : result.byPath.get(path)
    const shared = path === undefined ? result.shared : result.shared.filter(f => f.path === path)
    const dirClusters = dir ? [...new Map(dir.flatMap(p => result.byPath.get(p) ?? []).map(c => [c.id, c])).values()] : undefined
    const groups = dirClusters ?? (path === undefined ? result.clusters.filter(c => c.files > 1 || result.tiny || input.include_singletons) : cluster ? [cluster] : [])
    const members = cluster ? result.members.get(cluster.id)! : []
    const boundaries = cluster ? [...result.boundaries.get(cluster.id)!].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([target, edges]) => ({ target, edges })) : []
    const offset = ctx.page.offset, limit = ctx.limits.max_rows
    const total = path === undefined ? groups.length : members.length
    const more = offset + limit < total
    const data = {
      clusters: (path === undefined ? groups.slice(offset, offset + limit) : groups).map(c => ({ ...c, representative: result.members.get(c.id)![0]!.path })),
      members: members.slice(offset, offset + limit).map(m => ({ ...m })),
      boundaries: boundaries.slice(0, limit), total_boundaries: boundaries.length,
      shared: shared.slice(0, limit).map(f => ({ ...f })), total_shared: shared.length, singletons: result.singletons, tiny: result.tiny,
    }
    return { data, total, more, shrink: path === undefined ? 'clusters' : 'members',
      stop_reasons: more || shared.length > limit || boundaries.length > limit ? ['max_rows'] : [],
      limitations: [...(result.tiny ? ['Fewer than 20 indexed files in scope. All form one cluster.'] : []),
        ...(path && !cluster && !shared.length ? ['The subject is excluded by the file filters.'] : []),
        ...(dir ? [`The path is a directory: these are the clusters of its ${dir.length} indexed files. A cluster can span far more files than the directory.`] : [])],
      lean: d => [...(d.clusters as typeof data.clusters).map(c => `${quote(c.label)} ${quote(c.representative)} files=${c.files} cohesion=${c.cohesion} id=${c.id}`),
        ...(d.members as typeof data.members).map(m => `${quote(m.path)} internal_degree=${m.internal_degree}`),
        ...(d.boundaries as typeof data.boundaries).map(b => `to=${b.target} edges=${b.edges}`),
        ...(d.shared as typeof data.shared).map(f => `${quote(f.path)} shared degree=${f.degree}`)] }
  },

  find_duplicates(ctx, input) {
    if (input.subject_id && input.path) throw new ProofmeshError('INVALID_ARGUMENT', 'give subject_id or path')
    if (input.subject_id && !ctx.db.prepare('select 1 from symbol where id = ?').get(input.subject_id)) throw new ProofmeshError('NOT_FOUND', 'subject symbol is absent from the snapshot')
    const path = input.path === undefined ? undefined : fileAt(ctx, String(input.path)).path
    const cuts: Array<{ hash: string; members: number; shown: number }> = []
    const data = duplicateGroups(ctx.db, ctx.store, { ...input, path }, ctx.page.offset, ctx.limits.max_rows, ctx.limits.max_rows, cuts)
    // A symbol query's one group pages by its members, so its cursor continues that group; otherwise the cursor continues the groups.
    const more = input.subject_id ? cuts.length > 0 : ctx.page.offset + data.groups.length < data.total_groups
    return { data, total: data.total_groups, shrink: 'groups', keep: 1, more, ...(input.subject_id ? { next_offset: cuts.length ? ctx.page.offset + data.groups[0]!.symbols.length : null } : {}), stop_reasons: more || cuts.length ? ['max_rows'] : [],
      limitations: [data.status === 'no_body_hash' ? 'Snapshot has no body hashes. Index the repository again.' : 'Exact normalised declarations only.', ...(data.status === 'unique' ? ['unique: no qualifying twins.'] : []),
        ...cuts.map((c) => `Group ${c.hash} lists ${c.shown} of its ${c.members} members, the first ${ctx.limits.max_rows}; ${input.subject_id ? 'the cursor continues its members' : 'give subject_id or key of one of its members to page the rest'}.`)],
      lean: (d) => (d.groups as typeof data.groups).flatMap((g) => [`${g.hash} members=${g.members} tokens=${g.tokens} callers_overlap=${g.callers_overlap}`, ...g.symbols.map((s) => leanRow(s.name, s.path, s.line, [s.kind, `key=${quote(s.key)}`, ...(s.test ? ['test'] : [])]))]) }
  },

  get_cochanges(ctx, input) {
    const subjects = new Map<string, { id: string; path: string }>()
    for (const raw of (input.paths as string[] | undefined) ?? []) { const f = fileAt(ctx, raw, true); subjects.set(f.path, f) }
    for (const id of (input.subject_ids as string[] | undefined) ?? []) {
      const f = ctx.db.prepare('select f.id, f.path from symbol s join file f on f.id = s.file_id where s.id = ? union all select id, path from file where id = ?').get(id, id) as { id: string; path: string } | undefined
      if (!f) throw new ProofmeshError('NOT_FOUND', `symbol ${id} is not in snapshot ${ctx.snapshot.id}`)
      subjects.set(f.path, f)
    }
    if (!subjects.size) throw new ProofmeshError('INVALID_ARGUMENT', 'get_cochanges needs paths or subject_ids')
    const t: Thresholds = { min_shared: Number(input.min_shared ?? DEFAULT_THRESHOLDS.min_shared), min_degree: Number(input.min_degree ?? DEFAULT_THRESHOLDS.min_degree), max_files_per_commit: Number(input.max_files_per_commit ?? DEFAULT_THRESHOLDS.max_files_per_commit) }
    const history = readHistory(ctx.repo.root, snapshotCommit(ctx.db), input.window as Window | undefined)
    const r = partners(ctx.db, history, [...subjects.values()], t, (p) => isTestFile(ctx.db, p))
    const rows = r.rows.map((s) => ({ ...s, partners: input.only_unlinked === true ? s.partners.filter((p) => !p.linked) : s.partners }))
    const cut = rows.some((s) => s.partners.length > ctx.limits.max_rows)
    return {
      data: { subjects: rows.map((s) => ({ ...s, partners: s.partners.slice(0, ctx.limits.max_rows) })), history: historyHeader(history, r.bulk), thresholds: t },
      stop_reasons: cut ? ['max_rows'] : [], limitations: historyNotes(history, t, r.bulk), shrink: 'subjects',
      // One subject's rows are its partners; with more, each row says whose partner it is.
      lean: (data) => (data.subjects as typeof rows).flatMap((s, _, all) => s.partners.map((p) => `${leanPartner(p)}${all.length > 1 ? ` of=${quote(s.path)}` : ''}`)),
    }
  },

  find_hotspots(ctx, input) {
    const level = (input.level as 'file' | 'symbol' | undefined) ?? 'file', max = Number(input.max_files_per_commit ?? MAX_FILES_PER_COMMIT)
    const prefix = String(input.path_prefix ?? ''), generated = input.include_generated === true ? new Set<string>() : generatedPaths(ctx.db)
    const withSymbols = input.code_only === true ? new Set((ctx.db.prepare("select distinct f.path from symbol s join file f on f.id = s.file_id where s.kind <> 'module'").all() as Array<{ path: string }>).map((r) => r.path)) : null
    const keep = (p: string) => p.startsWith(prefix) && !generated.has(p) && (!withSymbols || withSymbols.has(p))
    const history = hotspotHistory(ctx.repo.root, snapshotCommit(ctx.db), input.window as Window | undefined)
    // No history answers no rows rather than zero counts (scenario 5).
    const r = !history.available ? { rows: [], bulk: 0 } : level === 'file' ? fileHotspots(ctx.db, history, max, keep) : symbolHotspots(ctx.db, ctx.repo.root, ctx.snapshot.id, history, max, keep, (h) => ctx.store.read(h))
    const end = ctx.page.offset + ctx.limits.max_rows
    return {
      data: { level, hotspots: r.rows.slice(ctx.page.offset, end), history: historyHeader(history, r.bulk), max_files_per_commit: max },
      total: r.rows.length, more: r.rows.length > end, stop_reasons: r.rows.length > end ? ['max_rows'] : [], shrink: 'hotspots',
      limitations: [...hotspotNotes(history, level, max, r.bulk), ...generatedNote(ctx, 'hotspots', input)],
      lean: (data) => (data.hotspots as Array<FileHotspot | SymbolHotspot>).map((h) => leanRow('name' in h ? leanName(h) : null, h.path, h.line, [`commits=${h.commits}`, `dependents=${h.dependents}`])),
    }
  },

  get_history(ctx, input) {
    // FR2040: one subject, a symbol (id, key or { name, path }) or a file path; a module symbol is its file.
    const given = ['subject_id', 'path'].filter((k) => input[k] !== undefined)
    if (given.length !== 1) throw new ProofmeshError('INVALID_ARGUMENT', 'give one of subject_id, key, or path')
    const sym = input.subject_id === undefined ? undefined : ctx.db.prepare('select s.id, s.kind, s.name, s.qualified_name, s.start_line, s.end_line, f.path, f.content_hash from symbol s join file f on f.id = s.file_id where s.id = ?').get(input.subject_id) as { id: string; kind: string; name: string; qualified_name: string; start_line: number; end_line: number; path: string; content_hash: string | null } | undefined
    if (input.subject_id !== undefined && !sym) throw new ProofmeshError('NOT_FOUND', `symbol ${String(input.subject_id)} is not in snapshot ${ctx.snapshot.id}`)
    const file = sym ? sym.path : fileAt(ctx, String(input.path)).path
    const history = subjectHistory(ctx.repo.root, snapshotCommit(ctx.db))
    const include = (input.include as Include[] | undefined) ?? [], size = Number(input.max_commits ?? 20)
    const traced = sym && sym.kind !== 'module' && sym.content_hash !== null
    if (sym && sym.kind !== 'module' && sym.content_hash === null) throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', `the content of ${file} was unavailable when the snapshot was sealed, so its symbols cannot be traced`)
    const r = !history.available ? { rows: [], total: 0 } : historyRows(ctx.repo.root, history, { ...(traced ? { id: sym.id, start_line: sym.start_line, end_line: sym.end_line, content_hash: sym.content_hash } : {}), path: file }, include, { offset: ctx.page.offset, size }, (h) => ctx.store.read(h))
    const generated = generatedPaths(ctx.db).has(file)
    const end = ctx.page.offset + size
    return {
      data: {
        subject: traced ? { kind: 'symbol', id: sym.id, name: sym.name, qualified_name: sym.qualified_name, path: file, line: sym.start_line } : { kind: 'file', path: file },
        commits: generated ? r.rows.map((c) => ({ ...c, generated: true as const })) : r.rows,
        history: history.available ? { available: true, commit: history.commit, commits_read: history.commits.length, shallow: history.shallow, capped: history.capped } : { available: false, commit: null, commits_read: 0, shallow: false, capped: false },
      },
      total: r.total, more: r.total > end, stop_reasons: r.total > end ? ['max_rows'] : [], shrink: 'commits',
      limitations: subjectHistoryNotes(history, !!traced, r.total),
      lean: (data) => (data.commits as Array<typeof r.rows[number]>).map((c) => [`${c.hash} ${c.date} +${c.lines_added ?? '-'} -${c.lines_deleted ?? '-'} ${visible(c.subject)}`, ...(c.change ? [`[${c.change}${c.moved_from ? ` from ${c.moved_from}` : ''}]`] : []), ...(c.generated ? ['[generated]'] : []), ...(c.author ? [`by ${visible(c.author)}`] : []), ...(c.body ? [`\n${visible(c.body)}`] : []), ...(c.diff ? [`\n${c.diff}`] : [])].join(' ')),
    }
  },

  get_session_trail(ctx, input) {
    const sessionId = String(input.session_id)
    const { entries: logged, cut } = ctx.catalog.trail(sessionId, ctx.repo.id)
    const recording = ctx.catalog.trailRecording(ctx.repo.id)
    // The queries proofmesh mcp recorded for the session (#50), one entry a subject, after what the plugin recorded.
    let seq = logged.at(-1)?.seq ?? 0
    const queried = ctx.catalog.querySteps(sessionId, ctx.repo.id).flatMap((q) => [...q.symbols.map((id) => ({ symbol_id: id })), ...q.paths.map((p) => ({ path: p }))]
      .map((subject) => ({ seq: ++seq, at: q.requested_at, kind: stepKind(q.tool), tool: q.tool, ...subject, outcome: 'ok' as const, query_id: q.query_id, snapshot_id: q.snapshot_id })))
    const entries: Array<TrailEntry & { query_id?: string; snapshot_id?: string }> = [...logged, ...queried]
    const here = idsHere(ctx, queried)
    const idOf = (e: (typeof entries)[number]) => (e.symbol_id && e.snapshot_id ? here.get(`${e.snapshot_id} ${e.symbol_id}`) : e.symbol_id)
    // A failed or denied call was attempted, not done. A search covers the files under the path it searched; a search of the whole
    // repository (.) covers no file in particular, since the trail keeps no matches.
    const done = entries.filter((e) => e.outcome === 'ok')
    const covers = (kind: string, d: { id: string; path: string }) => done.some((e) => e.kind === kind && ((e.symbol_id !== undefined && idOf(e) === d.id) || (e.path !== undefined && (d.path === e.path || d.path.startsWith(`${e.path}/`)))))
    const paths = [...new Set(done.flatMap((e) => (e.kind === 'changed' && e.path !== undefined ? [e.path] : [])))]
    type Declared = { id: string; kind: string; name: string; qualified_name: string; path: string; line: number }
    const declared = 'select s.id, s.kind, s.name, s.qualified_name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where'
    const fromPaths = paths.flatMap((p) => ctx.db.prepare(`${declared} f.path = ? and s.kind <> 'module' order by s.start_byte, s.id`).all(p) as Declared[])
    // A diff's changed and removed symbols, matched in this snapshot; those it does not hold are named in a limitation.
    const changedIds = done.filter((e) => e.kind === 'changed' && e.symbol_id !== undefined)
    const absent = changedIds.filter((e) => !idOf(e))
    const fromIds = [...new Set(changedIds.flatMap((e) => idOf(e) ?? []))].map((id) => ctx.db.prepare(`${declared} s.id = ?`).get(id) as Declared)
    const symbols = [...new Map([...fromPaths, ...fromIds].map((d) => [d.id, d])).values()]
    const missing = paths.filter((p) => !ctx.db.prepare('select 1 from file where path = ?').get(p))
    type Row = { id: string; kind: string; name: string; qualified_name: string; path: string; line: number; depth: number }
    let stopped = false
    const changed = symbols.map((s) => {
      // As analyze_impact does (#1000): a type follows references, any other subject also lists its direct referrers (#1053).
      const typeOnly = isTypeSubject(ctx.db, s.id)
      const { dependents, reached_by, stopped_by } = analyzeImpact(ctx.db, ctx.snapshot.id, [s.id], typeOnly ? [...IMPACT_TYPES, 'references'] : IMPACT_TYPES, ctx.limits.max_depth, ctx.limits.max_rows, undefined, false, undefined, !typeOnly)
      stopped ||= stopped_by !== null
      // The site of the use that reaches the change, as an impact row gives it; a peer reached through dispatch has its declaration.
      const row = (d: Impact['dependents'][number]): Row => {
        const via = reached_by.get(d.id), site = via ? siteOf(ctx.db, via) : null
        return { id: d.id, kind: d.kind, name: d.name, qualified_name: d.qualified_name, path: site?.path ?? d.path, line: site?.start_line ?? (ctx.db.prepare('select start_line from symbol where id = ?').get(d.id) as { start_line: number }).start_line, depth: d.depth }
      }
      const unopened = dependents.filter((d) => !covers('opened', d))
      return { ...s, never_seen: unopened.filter((d) => !covers('searched', d)).map(row), searched_only: unopened.filter((d) => covers('searched', d)).map(row), opened: dependents.filter((d) => covers('opened', d)).map(row) }
    })
    // Only a change the plugin recorded has a time of its own; a diff's is the time it was asked.
    const lastChange = done.filter((e) => e.kind === 'changed' && e.query_id === undefined).at(-1)?.at
    const snapshots = [...new Set(queried.map((e) => e.snapshot_id))]
    const absentCount = new Set(absent.map((e) => e.symbol_id)).size
    const entryRow = (e: (typeof entries)[number]) => [e.seq, e.kind, e.tool, quote(e.path ?? e.symbol_id ?? '-'), ...(e.outcome === 'failed' ? ['failed'] : []), ...(e.agent_id ? [`agent=${e.agent_id}`] : []), ...(e.snapshot_id && e.snapshot_id !== ctx.snapshot.id ? [`snapshot=${e.snapshot_id}`] : [])].join(' ')
    const rows = (list: Row[], tag: string) => list.map((d) => leanRow(leanName(d), d.path, d.line, [tag, `depth=${d.depth}`]))
    return {
      data: { session_id: sessionId, recording, cut, entries, changed },
      shrink: ['entries', 'changed'],
      limitations: [
        ...(recording ? [] : [`Session trail recording is off for ${ctx.repo.name}; a person turns it on with proofmesh trail on ${ctx.repo.id}, and the Claude Code plugin then records its sessions, and proofmesh mcp the subjects of each query.`]),
        ...(entries.length ? [] : [`No step of session ${sessionId} is recorded: it ran while recording was off, in another repository, or its records were deleted (gc, proofmesh trail purge).`]),
        ...(cut ? ['The trail was cut at 10,000 entries; later steps of the session were not recorded.'] : []),
        ...(lastChange && ctx.snapshot.published_at && ctx.snapshot.published_at < lastChange ? [`Snapshot ${ctx.snapshot.id} was published before the session's last change (${lastChange}); index again for the dependents of the code as it was changed.`] : []),
        ...(missing.length ? [`${missing.length} changed file${missing.length === 1 ? ' is' : 's are'} not in this snapshot: ${missing.slice(0, 20).join(', ')}.`] : []),
        ...(absentCount ? [`${absentCount} changed symbol${absentCount === 1 ? ' is' : 's are'} not in ${ctx.snapshot.id}; pass snapshot_id ${absent[0]!.snapshot_id} for ${absentCount === 1 ? 'its' : 'their'} dependents.`] : []),
        ...(snapshots.length > 1 ? [`The session queried ${snapshots.length} snapshots (${snapshots.join(', ')}); each entry names the one it queried, and a symbol of another snapshot is matched in ${ctx.snapshot.id} by its stable key.`] : []),
        ...(stopped ? ['The impact search stopped at a limit for a changed symbol; more dependents may exist.'] : []),
        'A dependent counts as opened when a successful opened entry names its file or its symbol; a search covers the files under the path it searched, and a search of the whole repository covers none, since the trail keeps no matches. Of the steps taken through Bash, only a plain cat, head, tail, sed -n, grep, rg or find command that names its paths is recorded.',
        ...(queried.length ? ['Of the queries proofmesh mcp recorded, a search counts the symbols on the page it returned as searched; a diff (compare_snapshots) its removed and changed symbols, on its base snapshot, as changed; a claim its source and target; any other query the symbols its input names, as opened.'] : []),
      ],
      lean: (data) => [
        ...(data.entries as typeof entries).map(entryRow),
        ...(data.changed as typeof changed).flatMap((c) => [leanRow(leanName(c), c.path, c.line, ['changed']), ...rows(c.never_seen, 'never_seen'), ...rows(c.searched_only, 'searched_only')]),
      ],
    }
  },

  prepare_verification(ctx, input) {
    const v = prepare(ctx.catalog, ctx.repo.id, ctx.snapshot.id, input as Parameters<typeof prepare>[3], 'tool')
    return { data: { verification: { ...v, record_valid: null }, next: `A person reads the binding, then: proofmesh verification approve ${v.id} && proofmesh verification run ${v.id}` }, limitations: ['Nothing has run. Only a person can approve, once, and run it; the run happens outside the query service in a disposable copy of the snapshot.'] }
  },

  get_verification(ctx, input) {
    requireEnabled(ctx.catalog)
    const v = ctx.catalog.verification(String(input.verification_id))
    if (!v || v.repository_id !== ctx.repo.id) throw new ProofmeshError('NOT_FOUND', `no verification ${String(input.verification_id)} for this repository`)
    const log = path.join(ctx.dataDir, 'verification', v.id, 'output.log')
    const record = v.record as { record: RunRecord; mac: string } | null
    return {
      data: { verification: { ...v, record_valid: record ? verifyRecord(ctx.dataDir, record) : null }, output: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : null },
      limitations: record?.record.sandbox === 'process' ? ['The run was a plain process with limits on time and output; network and filesystem policy were not enforced by a sandbox. Run with --container for isolation.'] : [],
    }
  },

  get_claims(ctx) {
    const all = ctx.catalog.claims()
    return { data: { claims: all.slice(0, ctx.limits.max_rows) }, stop_reasons: all.length > ctx.limits.max_rows ? ['max_rows'] : [], shrink: 'claims', limitations: ['A verdict holds for the snapshot it names; verify again to check it against the current one.'] }
  },

  verify_claim(ctx, input) {
    let claimId = input.claim_id as string | undefined
    if (!claimId) {
      const c = input.claim as { statement: string; proposition: Proposition } | undefined
      if (!c) throw new ProofmeshError('INVALID_ARGUMENT', 'give a structured claim or a stored claim_id')
      claimId = ctx.catalog.storeClaim(c.statement, c.proposition)
    }
    const stored = ctx.catalog.claim(claimId)
    if (!stored) throw new ProofmeshError('NOT_FOUND', `no stored claim ${claimId}`)
    const r = verify(ctx.db, ctx.store, stored.proposition as Proposition, { maxDepth: ctx.limits.max_depth, maxRows: ctx.limits.max_rows, deadline: ctx.started + ctx.limits.timeout_ms }, { snapshot: ctx.snapshot.id, current: ctx.catalog.currentSnapshot(ctx.repo.id)?.id ?? null })
    const runId = ctx.catalog.recordVerification(claimId, ctx.snapshot.id, r.verdict, r.layers, r.dependencies)
    return {
      data: { claim_id: claimId, run_id: runId, statement: stored.statement, proposition: stored.proposition, verdict: r.verdict, layers: r.layers, dependencies: r.dependencies },
      evidence_ids: r.dependencies.evidence, limitations: r.limitations,
    }
  },

  save_memory(ctx, input) {
    const id = String(input.id), refs = (input.nodes as string[] | undefined) ?? []
    if (!(NOTE_KINDS as readonly string[]).includes(String(input.kind))) throw new ProofmeshError('INVALID_ARGUMENT', `kind must be one of ${NOTE_KINDS.join(', ')}`)
    ctx.catalog.saveAgentNote({ id, title: String(input.title), kind: String(input.kind), refs, body: String(input.body) })
    const missing = refs.filter((r) => !resolveRef(ctx.db, r))
    return {
      data: { id, staleness: 'unaccepted', missing_refs: missing },
      limitations: ['A saved note is a proposal: get_memory reports it as unaccepted until a person accepts it with proofmesh notes accept.', ...(missing.length ? [`${missing.length} reference(s) do not resolve in this snapshot.`] : [])],
    }
  },

  get_memory(ctx, input) {
    // A path names its file's module symbol; a file without one matches no note.
    const symbolId = input.path !== undefined ? (fileAlias(ctx.db, fileAt(ctx, String(input.path)).id) ?? '') : (input.symbol_id as string | undefined)
    const q = (input.query as string | undefined)?.toLowerCase()
    const all = ctx.catalog.notes()
    const matching = all.filter((n) => {
      if (symbolId !== undefined && !n.refs.some((r) => resolveRefs(ctx.db, r).includes(symbolId))) return false
      if (q && !`${n.title}\n${n.body}\n${n.refs.join('\n')}`.toLowerCase().includes(q)) return false
      return true
    })
    const notes = matching.slice(0, ctx.limits.max_rows).map((n) => {
      const missing = n.refs.filter((r) => !resolveRefs(ctx.db, r).length)
      const ambiguous = n.refs.flatMap((r) => { const hits = resolveRefs(ctx.db, r); return hits.length > 1 ? [{ ref: r, keys: hits.map((h) => (ctx.db.prepare('select stable_key from symbol where id = ?').get(h) as { stable_key: string }).stable_key).sort() }] : [] })
      return { id: n.id, title: n.title, kind: n.kind, status: n.status, target: n.target, refs: n.refs, missing_refs: missing, ambiguous_refs: ambiguous, staleness: staleness(ctx.db, n.refs, n.fingerprint, ambiguous.length > 0), accepted_by: n.accepted_by, accepted_at: n.accepted_at, sources: n.sources, body: n.body.length > 4000 ? `${n.body.slice(0, 4000)}…` : n.body }
    })
    const limitations = [
      'Notes are curated by people; a note marked changed describes code whose relationships moved since it was accepted, and may be out of date. One marked tier_changed describes code whose file was analysed by another tier since, with its content unchanged.',
      ...(notes.some((n) => n.missing_refs.length) ? ['With snapshot format 0.8, qualified names changed (FR146): a reference written in the older form (Java, Kotlin, Scala and PHP names started with the file path; Go and Rust members lacked their receiver or impl type) no longer matches. Rewrite it with the qualified name find_symbols or get_symbol shows.'] : []),
      ...(all.length === 0 ? ['No notes are synced in this workspace; a person adds a notes directory with proofmesh notes add and syncs it.'] : []),
    ]
    return { data: { notes, total: matching.length }, stop_reasons: matching.length > ctx.limits.max_rows ? ['max_rows'] : [], limitations, shrink: 'notes' }
  },

  search_sources(ctx, input) {
    if ((input.mode ?? 'lexical') !== 'lexical') throw new ProofmeshError('INVALID_ARGUMENT', 'only lexical search is available in this version; semantic candidates are optional and not installed', { detail: 'semantic_unavailable' })
    const r = searchSources(ctx.db, ctx.store, { text: String(input.text), caseSensitive: input.case_sensitive === true, pathPrefix: input.path_prefix as string | undefined, maxRows: ctx.limits.max_rows, maxBytes: ctx.limits.max_bytes, deadline: ctx.started + ctx.limits.timeout_ms, fileOffset: ctx.page.offset })
    const scanned = ctx.page.offset + r.files_scanned
    const limitations: string[] = [
      'Lexical matches in the indexed files of this snapshot, not a semantic search.',
      ...(r.stopped === 'timeout' ? [`The scan stopped at the time limit after ${scanned} of ${r.files_total} files; at this call's rate the rest takes about ${r.files_scanned ? Math.ceil((r.files_total - scanned) / r.files_scanned) : 'many'} more call${r.files_scanned && Math.ceil((r.files_total - scanned) / r.files_scanned) === 1 ? '' : 's'}, so a local text search of the working tree may be faster.`] : []),
      ...(r.overflow ? [`${r.overflow} has more matches than one page holds; only its first ${r.hits.length} are listed.`] : []),
    ]
    const notes = notesMatching(ctx.catalog.notes(), String(input.text))
    for (const n of notes) limitations.push(`Note ${n.id} says ${n.target ?? 'the code it names'} writes text like this (pattern ${n.pattern}): look for its callers, since the text itself may appear nowhere in source.`)
    // The scan budgets rows and bytes itself, file by file, so the page is whole files and the cursor continues at the next.
    const data = { hits: r.hits, files_scanned: scanned, files_total: r.files_total, ...(notes.length ? { notes } : {}) }
    const result: Partial = { data, stop_reasons: r.stopped ? [r.stopped] : [], limitations, next_offset: r.next_offset, shrink: 'hits', keep: 1 }
    // A hit the byte budget drops takes its whole file with it, and the cursor continues at that file: no hit is skipped or repeated.
    // The first file is never cut: a page continues at a file, so cutting inside it would skip the hits cut (FR368).
    result.prune = (d) => {
      const hits = d.hits as unknown[]
      const dropped = r.hit_files[hits.length]!
      if (r.hit_files[0] === dropped) throw new ProofmeshError('INVALID_ARGUMENT', `max_bytes ${ctx.limits.max_bytes} is too small for the matches of one file in a search_sources answer; raise it or narrow path_prefix`, { detail: 'max_bytes_too_small', max_bytes: ctx.limits.max_bytes })
      while (hits.length && r.hit_files[hits.length - 1] === dropped) hits.pop()
      d.files_scanned = result.next_offset = dropped
    }
    return result
  },

  search_concepts(ctx, input) {
    // A snapshot sealed before format 0.13 has no term index: said, not answered as if nothing matched.
    if (!ctx.db.prepare("select 1 from sqlite_master where name = 'term'").get()) {
      return { data: { symbols: [], files: [], terms: [] }, limitations: [`Snapshot ${ctx.snapshot.id} was built before concept search had a term index (snapshot format 0.13); index the repository again.`], shrink: 'symbols', lean: () => [] }
    }
    // A ranking, not a listing: 20 rows of each unless max_rows asks for more or fewer.
    const rows = (input.limits as Limits | undefined)?.max_rows ?? Math.min(20, ctx.limits.max_rows)
    const prefix = input.path_prefix as string | undefined
    if (input.mode === 'semantic') {
      const symbols = semanticConcepts(ctx, { text: String(input.text), kinds: input.kinds as string[] | undefined, pathPrefix: prefix, includeTests: input.include_tests === true, rows: Math.min(rows, ctx.limits.max_rows), generated: generatedPaths(ctx.db) })
      return {
        data: { symbols, files: [], terms: [] }, limitations: ['Ranked by a local embedding model of each symbol\'s name, signature and doc comment (the embeddings extension), not by words: a search, not evidence. No relationship is inferred from it.'], shrink: ['symbols'], keep: 1,
        lean: (data) => (data.symbols as typeof symbols).map((s) => leanRow(leanName(s), s.path, s.start_line, [s.kind, `score=${s.score}`, 'ranked=embedding'])),
      }
    }
    const r = searchConcepts(ctx.db, { text: String(input.text), kinds: input.kinds as string[] | undefined, pathPrefix: prefix, includeTests: input.include_tests === true, rows: Math.min(rows, ctx.limits.max_rows), generated: generatedPaths(ctx.db) })
    const limitations = [
      ...(r.terms.length ? [] : ['no indexed term matched: no word of the text occurs in the indexed files of this snapshot, so nothing is ranked.']),
      ...(r.terms.length && !r.matched ? [`No indexed file${prefix ? ` under path_prefix ${prefix}` : ''} holds a term of the text, so nothing is ranked.`] : []),
      ...(r.dropped ? [`The text has ${r.terms.length + r.dropped} indexed terms; only the ${MAX_TERMS} heaviest were ranked by, and ${r.dropped} lighter ones were left out.`] : []),
    ]
    const tags = (x: { score: number; terms: string[]; via?: string }) => [`score=${x.score}`, ...(x.terms.length ? [`terms=${x.terms.join(',')}`] : []), ...(x.via ? [`via=${x.via}`] : [])]
    return {
      data: { symbols: r.symbols, files: r.files, terms: r.terms, ...(r.dropped ? { terms_dropped: r.dropped } : {}) }, limitations, shrink: ['files', 'symbols'], keep: 1,
      lean: (data) => [
        ...(data.symbols as typeof r.symbols).map((s) => leanRow(leanName(s), s.path, s.start_line, [s.kind, ...tags(s)])),
        ...(data.files as typeof r.files).map((f) => leanRow(null, f.path, f.line, ['file', ...tags(f)])),
      ],
    }
  },

  find_tests(ctx, input) {
    const ids = [...((input.subject_ids as string[] | undefined) ?? [])]
    for (const id of ids) if (!ctx.db.prepare('select 1 from symbol where id = ?').get(id)) throw new ProofmeshError('NOT_FOUND', `symbol ${id} is not in snapshot ${ctx.snapshot.id}`)
    const files: string[] = []
    for (const raw of (input.paths as string[] | undefined) ?? []) {
      const f = fileAt(ctx, raw)
      const rows = fileDeclared(ctx.db, f.id)
      if (!rows.length) throw new ProofmeshError('NOT_FOUND', `no symbols in ${f.path} in snapshot ${ctx.snapshot.id}`)
      ids.push(...rows)
      files.push(f.id)
    }
    if (!ids.length) throw new ProofmeshError('INVALID_ARGUMENT', 'name at least one symbol or path')
    const follow = resolveFollow(ctx.db, input.include_inferred, ids)
    const local = testReach(ctx.db, ctx.snapshot.id, ids, files, (h) => ctx.store.read(h), ctx.limits.max_depth, isTestCode, follow.on)
    // FR1260: with include_workspace, the tests in the other members of this repository's workspaces that reach the subjects through the
    // packages this repository builds, or through a member that reaches them (FR1262): each member's tests of the sites linked to what reaches
    // the subjects, one deeper than that site. Its chain runs in its own repository and ends at the call that crosses out of it.
    type Row = TestRow & { chain: ReturnType<typeof local.chain>; repository?: Inbound['repository']; findings?: number }
    const ws = input.include_workspace === true ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, (w) => {
      const types = ['calls', ...DISPATCH_TYPES]
      const walk = analyzeImpact(ctx.db, ctx.snapshot.id, ids, types, ctx.limits.max_depth, Number.MAX_SAFE_INTEGER)
      const reached = new Map<string, number>([...ids.map((id) => [id, 0] as const), ...walk.dependents.map((d) => [d.id, d.depth] as const)])
      const across = workspaceDependents(w, reached, types, ctx.limits.max_depth)
      const found = new Map<string, Row>()
      for (const g of across.groups) {
        const side = w.member(g.repository.id, g.snapshot_id)
        const t = testReach(side.db, side.snapshot_id, g.ids, [], (h) => ctx.store.read(h), ctx.limits.max_depth - g.depth, isTestCode)
        const crossing = new Map(g.rows.map((x) => [x.source.key, x.site]))
        for (const row of t.rows) {
          const chain = t.chain(row), last = chain.at(-1), out = last && crossing.get(last.key)
          const x: Row = { ...row, depth: row.depth + g.depth, evidence: row.evidence === 'call' ? 'transitive_call' : row.evidence, basis: g.basis === 'inferred' ? 'inferred' : row.basis, chain: out ? [...chain.slice(0, -1), { ...last!, path: out.path, line: out.start_line }] : chain, repository: g.repository }
          const k = `${g.repository.id}:${row.id}`, had = found.get(k)
          if (!had || had.depth > x.depth || (had.depth === x.depth && had.basis === 'inferred' && x.basis === 'observed')) found.set(k, x)
        }
      }
      const rows = [...found.values()].sort((a, b) => a.depth - b.depth || cmp(a.repository!.name, b.repository!.name) || cmp(a.path, b.path) || a.line - b.line || cmp(a.id, b.id))
      return { header: w.header, limitations: [...w.limitations, ...mismatchNotes(across.notes)], rows, stopped: across.stopped }
    }) : null
    // FR2063: an imported report's coverage of the subjects, and each test it names as running them that no chain above lists (scenario 5).
    const coverage = ctx.catalog.coverageImports(ctx.repo.id), cov = coverageOf(ctx.db, coverage, ids)
    const listed = new Set(local.rows.map((t) => t.id)), unnamed: string[] = []
    const byCoverage = (cov?.tests ?? []).flatMap((name): Row[] => {
      // shortcut: a report's test name is matched to a test symbol by its whole name or the part after its last ::, # or dot; map names a runner writes otherwise when one turns up.
      const tail = name.split(/::|#|\./).pop()!
      const hits = (ctx.db.prepare("select s.id, s.kind, s.name, s.qualified_name, s.start_line, s.file_id, f.path from symbol s join file f on f.id = s.file_id where s.kind != 'module' and (s.name in (?, ?) or s.qualified_name = ?)").all(name, tail, name) as Array<{ id: string; kind: string; name: string; qualified_name: string; start_line: number; file_id: string; path: string }>)
        .filter((h) => inTestCode(ctx.db, h, isTestCode))
      if (hits.length !== 1) { unnamed.push(name); return [] }
      const h = hits[0]!
      return listed.has(h.id) ? [] : [{ id: h.id, kind: h.kind, name: h.name, qualified_name: h.qualified_name, path: h.path, project: projectOf(ctx.db, h.file_id), line: h.start_line, depth: 1, evidence: 'coverage', basis: 'observed', chain: [] }]
    })
    const r = { ...local, rows: [...local.rows.map((t): Row => ({ ...t, chain: local.chain(t) })), ...(ws?.rows ?? []), ...byCoverage] }
    const run = (w: Workspace | null) => runtimeDependents(ctx, w, ids, ['calls','uses_hook','renders'], true)
    const runtime = input.include_observed === true ? (input.include_workspace === true ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, run) : run(null)) : null
    const staticIds = new Set(r.rows.map(x => x.id))
    const extra = (runtime?.rows ?? []).filter(x => !staticIds.has(x.id)).map(({ relationship, ...x }) => ({ ...x, evidence: 'runtime' as const }))
    const allRows = [...r.rows, ...extra]
    const end = ctx.page.offset + ctx.limits.max_rows, executing = extra.length + r.rows.filter((t) => EXECUTING.has(t.evidence)).length
    // A subject whose file's calls are not resolved has no call to find a test through: say so, since no row would not mean no test.
    // Not for a subject whose candidate calls were followed: it has candidate sites of its own, so some of its calls are read, as inferred (FR205).
    const ownSites = (id: string) => { const n = sitesNaming(ctx.db, [id], ['calls']); return n.followable + n.capped > 0 }
    const noCalls = [...new Set(ids.flatMap((id) => {
      const f = ctx.db.prepare("select f.language, json_extract(f.capabilities, '$.resolved_calls') as calls from symbol s join file f on f.id = s.file_id where s.id = ?").get(id) as { language: string | null; calls: string | null } | undefined
      return f?.language && f.calls === 'unsupported' && !(follow.on && ownSites(id)) ? [ADAPTER_LANGUAGE_NAMES[f.language] ?? f.language] : []
    }))].sort()
    const byProject = new Map<string, number>()
    for (const t of [...local.rows, ...extra.filter(x => !x.repository)]) byProject.set(t.project ?? '(no project)', (byProject.get(t.project ?? '(no project)') ?? 0) + 1)
    // Lean states only what applies to this answer; the tool description carries the standing caveats.
    const limitations = [
      ...(runtime ? [absenceNote] : []),
      ...(runtime?.stopped ? [`Runtime traversal stopped at ${runtime.stopped}.`] : []),
      ...(ctx.lean ? [] : [
        runtime ? 'Runtime rows follow imported calls. Tests behind other unresolved calls can still be missed.' : 'Static reach only: tests that reach the code through unresolved calls, reflection, or configuration are missed.',
        `Test code is recognised ${TEST_RECOGNISED}.`,
        'In a file whose adapter sent no test roles (TypeScript, JavaScript, a language with no markers, a file with no test attribute or marker), every symbol in test code counts as a test, so a helper there, such as a fixture builder or a beforeEach body, is listed as one.',
      ]),
      ...(noCalls.length ? [`Calls in ${noCalls.join(' and ')} are not resolved yet, so no test is listed as executing code in ${noCalls.length === 1 ? 'it' : 'them'}; a test that calls it is not found.`] : []),
      ...(r.unfollowed.length ? [`In this snapshot, calls through interfaces and base classes are not followed for ${r.unfollowed.join(', ')} code, so a test that reaches a member only by dispatch is missed.`] : []),
      ...(follow.on ? inferredNotes(follow, r.sites, ids.length) : r.ambiguous ? [`${r.ambiguous} call site${r.ambiguous === 1 ? '' : 's'} with no single resolved target name${r.ambiguous === 1 ? 's' : ''} code on these paths as a candidate; a test that reaches the subject only through one is not listed.`] : []),
      ...(r.rows.some((t) => t.evidence === 'import_only') ? ['An import_only row is a test file that imports the subject by name, its whole module, or for a file subject the file, and in which nothing calls or references it.'] : []),
      ...(ws ? [...ws.limitations, ...(ws.rows.length ? ['Tests in other repositories carry their repository; by_project counts this repository\'s tests only.'] : [])]
        : ctx.catalog.workspaces().some((w) => w.members.includes(ctx.repo.id)) ? ['Tests in the other repositories of this workspace are not searched.'] : []),
      ...(r.stopped_by || ws?.stopped ? [`The search stopped at the ${r.stopped_by === 'node_budget' ? 'node budget' : 'depth limit'}; more tests may reach this code.`] : []),
      ...(cov ? [cov.stale
        ? `The coverage report ${cov.source} was imported before these files last changed, so its coverage is stale and says nothing here; import a new report to refresh it.`
        : `coverage is what the report ${cov.source} (${cov.format}) says its test run executed; Proofmesh ran no test. A line counts for the innermost symbol that holds it, so a declaration line that runs at import, such as a Python def, counts as executed.`] : []),
      ...(unnamed.length ? [`${unnamed.length} test${unnamed.length === 1 ? '' : 's'} the coverage report names as running this code ${unnamed.length === 1 ? 'is' : 'are'} not one test symbol of this snapshot, so not listed: ${unnamed.slice(0, 10).join(', ')}${unnamed.length > 10 ? ', ...' : ''}.`] : []),
    ]
    const stopped = r.stopped_by ?? (ws?.stopped ? 'max_depth' : null), counts = findingCounts(ctx.db, ctx.catalog.sarifImports(ctx.repo.id))
    return {
      data: {
        tests: allRows.slice(ctx.page.offset, end).map((t) => !t.repository && counts.get(t.id) ? { ...t, findings: counts.get(t.id)! } : t),
        totals: { tests: allRows.length, executing, not_executing: allRows.length - executing, by_basis: byBasis(r.rows), by_project: [...byProject].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name, count]) => ({ name, count })) },
        observed: observedOf(cov, coverage.length > 0), ...(cov ? { coverage: coverageData(cov) } : {}), stopped_by: stopped, ...(ws ? { workspace: ws.header } : {}),
      },
      ...(cov ? { header: cov.stale ? `coverage stale ${cov.source}` : `${cov.executed ? '' : 'not '}executed by coverage ${cov.source}` } : {}),
      stop_reasons: [...(runtime?.stopped ? [runtime.stopped === 'node_budget' ? 'max_rows' as const : runtime.stopped] : []), ...(stopped === 'max_depth' ? ['max_depth' as const] : []), ...(allRows.length > end ? ['max_rows' as const] : [])], more: allRows.length > end, limitations, shrink: 'tests', total: allRows.length,
      // A lean row is the test at its first call toward the subject, as an impact row is; a call is depth=1, a transitive call deeper (FR097, FR101).
      lean: (data) => (data.tests as Array<Row | typeof extra[number]>).map((t) => t.evidence === 'runtime' ? leanRow(leanName(t), t.path, t.line, ['runtime', `depth=${t.depth}`]) : t.evidence === 'import_only'
        ? leanRow(null, t.path, t.line, ['import_only', ...(t.basis === 'inferred' ? ['inferred'] : []), ...(t.repository ? [repoTag(t.repository)] : [])])
        : t.evidence === 'coverage' ? leanRow(leanName(t), t.path, t.line, ['coverage', ...(t.findings ? [`findings=${t.findings}`] : [])])
        : leanRow(leanName(t), t.chain[0]!.path, t.chain[0]!.line, [`depth=${t.depth}`, ...(t.evidence === 'dispatch' || t.evidence === 'reference' ? [t.evidence] : []), ...(t.basis === 'inferred' ? ['inferred'] : []), ...(t.repository ? [repoTag(t.repository)] : []), ...(t.findings ? [`findings=${t.findings}`] : [])])),
    }
  },

  find_unused(ctx, input) {
    const kinds = (input.kinds as string[] | undefined) ?? ['function', 'class', 'struct', 'interface', 'type_alias', 'enum', 'variable']
    const local = findUnused(ctx.db, ctx.store, { deadline: ctx.started + ctx.limits.timeout_ms, kinds, pathPrefix: input.path_prefix as string | undefined, topLevelOnly: input.top_level_only !== false, includeTests: input.include_tests === true, includeGenerated: input.include_generated === true })
    const { checked, stopped, fallback } = local
    // #884: with include_workspace, the other members of this repository's linked workspaces are counted as users, from the sealed link file.
    const across = input.include_workspace === true ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, (w) => ({ ...unusedAcross(w, local.rows, input.include_tests === true), limitations: w.limitations, unlinked: w.unlinked })) : null
    const rows = across?.rows ?? local.rows
    const count = (f: (r: UnusedRow) => boolean) => rows.filter(f).length
    const by = (b: UnusedRow['by']) => count((r) => r.by === b)
    const totals = { checked, unused: count((r) => r.group === 'unused'), reachable_only_by: { test: by('test'), framework: by('framework'), public_export: by('public_export') }, possibly_used: count((r) => r.group === 'possibly_used') }
    const refs = referencesNote(snapshotSummary(ctx.db, ctx.snapshot.id).capabilities.references)
    const end = ctx.page.offset + ctx.limits.max_rows
    const limitations = [
      ...(fallback.files ? [`The syntax tier read ${fallback.files} file${fallback.files === 1 ? '' : 's'} of this snapshot because an adapter could not analyse them (${fallback.reasons.join(', ')}), and it resolves no call or import, so a symbol in a language it read is listed possibly_used, never unused: this list is not evidence of non-use. Make the adapter available (for a memory budget, \`proofmesh repo config <repository> --adapter <id> --memory-mb <MB>\`) and index again.`] : []),
      'A symbol is unused when no resolved relationship from another symbol uses it (a call, reference, import, inheritance or injection). A use by reflection, configuration, a string or a call that did not resolve is not seen, so read possibly_used and the unresolved calls before deleting anything.',
      ...(refs ? [refs] : []),
      ...(rows.some((r) => r.group === 'possibly_used' && r.sites && !recordsReferences(r.path, r.kind)) ? ['A symbol whose language records no reference to its kind (Go, Java, PHP and others) is possibly_used while its name appears elsewhere in the repository (sites counts those mentions), and unused only when nothing else names it.'] : []),
      ...(snapshotScope(ctx.db) ? ['This snapshot is scoped: callers, importers and references in paths outside the scope were not read, so a symbol listed unused here may be used there.'] : []),
      ...(rows.some((r) => r.scan) ? [`A C# class that no code uses, in a project that code scans by reflection, is possibly_used, never unused: the scan registers classes at run time; its filter is read where it has a common shape (a base type or interface, a name suffix, a handler interface), and a scan whose filter is not read leaves every class of its project possible. Scans: ${[...new Set(rows.flatMap((r) => (r.scan ? [r.scan] : [])))].slice(0, 5).join('; ')}.`] : []),
      ...(local.scans.open.length && rows.some((r) => r.group === 'unused' && r.path.endsWith('.cs')) ? [`${local.scans.open.length} assembly scan${local.scans.open.length === 1 ? '' : 's'} (${local.scans.open.slice(0, 3).join('; ')}) name${local.scans.open.length === 1 ? 's' : ''} no assembly the index can read, so a C# class listed unused may be registered by ${local.scans.open.length === 1 ? 'it' : 'them'}.`] : []),
      ...(rows.some((r) => r.group === 'possibly_used' && r.path.endsWith('.rb') && r.kind === 'class') ? ['Ruby classes are never listed as unused: the syntax tier does not resolve constants or autoloading, so a use of a class is not seen; search for the constant before deleting.'] : []),
      ...(across ? [across.read.length ? `include_workspace read ${across.read.map(repoTag).join(', ')} from the sealed link file: a symbol one of them uses through a resolved link is not listed, and a public export none of them reaches stays reachable_only_by public_export, because no member uses it but an application outside the workspace may. Their calls that did not resolve and name a symbol count as possibly_used sites. Only symbols are checked across members: a file (kind module) is judged on this repository alone.` : 'include_workspace read no other member, so nothing was added to this repository alone.', ...across.limitations, ...across.unlinked] : []),
      ...(totals.reachable_only_by.public_export ? ['public_export: exported (export, or an export list) from a file that a package.json main, module, types or exports names, or that such a file re-exports; a file re-exported by name counts whole.'] : []),
      ...(input.include_tests === true ? [] : ['Test code was not checked; a symbol only test code uses is listed under reachable_only_by test.']),
      ...generatedNote(ctx, 'dead code', input),
      ...(stopped ? [`The check stopped at timeout_ms ${ctx.limits.timeout_ms} after ${checked} candidates: later symbols were not checked, so this list is incomplete. Narrow path_prefix or raise timeout_ms.`] : []),
    ]
    return {
      data: { symbols: rows.slice(ctx.page.offset, end), totals }, more: rows.length > end, stop_reasons: [...(rows.length > end ? ['max_rows' as const] : []), ...(stopped ? ['timeout' as const] : [])], limitations, shrink: 'symbols',
      lean: (data) => (data.symbols as UnusedRow[]).map((r) => leanRow(leanName(r), r.path, r.line, [r.kind, r.group === 'reachable_only_by' ? `reachable_only_by=${r.by}` : r.group, ...(r.sites ? [`sites=${r.sites}`] : []), ...(r.inferred ? ['inferred'] : [])])),
    }
  },

  find_cycles(ctx, input) {
    const r = findCycles(ctx.db, { pathPrefix: input.path_prefix as string | undefined, includeTypeOnly: input.include_type_only !== false, includeTests: input.include_tests !== false, isTest: isTestPath })
    const end = ctx.page.offset + ctx.limits.max_rows
    const typeOnly = r.cycles.filter((c) => c.type_only).length
    const totals = { cycles: r.cycles.length, type_only: typeOnly, files: new Set(r.cycles.flatMap((c) => c.files)).size, edges: r.edges.length }
    const limitations = [
      `${totals.cycles} cycle${totals.cycles === 1 ? '' : 's'} over ${totals.files} file${totals.files === 1 ? '' : 's'}: ${totals.cycles - typeOnly} runtime, ${typeOnly} only through type-only imports (type_only); ${totals.edges} import${totals.edges === 1 ? '' : 's'} inside them.`,
      'Only imports that resolved to a file of the repository, or that bind one module by name (inferred), are edges; an import that did not resolve can hide a cycle.',
    ]
    return {
      data: { cycles: r.cycles, edges: r.edges.slice(ctx.page.offset, end), totals }, more: r.edges.length > end, stop_reasons: r.edges.length > end ? ['max_rows'] : [], limitations, shrink: 'edges',
      lean: (data) => (data.edges as CycleEdge[]).map((e) => leanRow(e.to, e.from, e.line, [`cycle=${e.cycle}`, ...(e.kind === 'static' ? [] : [e.kind]), ...(e.inferred ? ['inferred'] : [])])),
    }
  },

  find_entry_points(ctx, input) {
    const roots = findEntryPoints(ctx.db, ctx.store, { pathPrefix: input.path_prefix as string | undefined, includeTests: input.include_tests === true, includeGenerated: input.include_generated === true, isTest: isTestPath })
    const search = input.target_id ? entryWitnesses(ctx, roots, String(input.target_id), input.alternative === true) : undefined
    const rows = search?.hits ?? roots
    const end = ctx.page.offset + ctx.limits.max_rows
    const totals = { not_imported: 0, endpoint: 0, job: 0, main: 0, bin: 0, exports: 0, deploy: 0, storybook: 0 }
    for (const e of rows) totals[e.reason]++
    const limitations = [
      'A module is not_imported when no file under the prefix imports it through a resolved import (static, dynamic or re-export): an entry point, a script, or a file nothing uses. A file loaded by path at run time (a worker, a preload, a config) is listed too.',
      ...(rows.some((e) => e.reason === 'not_imported' && /\.(?:java|kts?|go)$/.test(e.path)) ? ['Java, Kotlin and Go files of one package use each other with no import, so one of them is listed as not_imported only when no other file under the prefix has a resolved or candidate call, reference, inheritance or package import that names it; a use through an unresolved call is not seen.'] : []),
      ...(totals.storybook ? ['A storybook entry is a story file (*.story.* or *.stories.*): Storybook loads it by convention, so no file imports it.'] : []),
      'Framework entry points are the endpoints and jobs the snapshot records, an endpoint that is only the target of an outbound call (a fetch or HTTP client) left out as a client; package entries come from package.json main, module, types, exports and bin, mapped to the indexed file they name (a .js path to its .ts source), else shown at the manifest as not_indexed. A deploy entry is a module a Dockerfile, Compose service, Kubernetes workload or CI job runs, inferred from the command its deploy file writes.',
      ...generatedNote(ctx, 'entry points', input),
    ]
    // No endpoint although ASP.NET Core actions were seen and left unrouted: say why, so an empty answer is not read as none exist.
    if (!totals.endpoint && (ctx.db.prepare("select count(*) as n from assertion where type = 'exposes' and resolution = 'unresolved'").get() as { n: number }).n) limitations.push(`No endpoint was recorded, but some handlers were found whose route is not known (${ctx.db.prepare("select 1 from file where path like '%.cs'").get() ? 'conventional routing with no constant MapControllerRoute template, ' : ''}a route that is not a constant, or a route token the rules do not model); see get_relationships on a handler for the reason.`)
    // A route call the rules could not read is no endpoint, so the answer names where (#962).
    const unread = ctx.db.prepare("select id, json_extract(detail, '$.why') as why from assertion where type = 'exposes' and resolution = 'unresolved' and json_extract(detail, '$.rule') = 'express_route' and json_extract(detail, '$.why') is not null order by site_path, id limit 4").all() as Array<{ id: string; why: string }>
    if (unread.length) limitations.push(`Some Express route calls were not read as endpoints: ${unread.slice(0, 3).map((u) => { const site = siteOf(ctx.db, u.id); return `${site.path}:${site.start_line} (${u.why})` }).join('; ')}${unread.length > 3 ? '; more' : ''}.`)
    if (search) limitations.push('Static reachability on this snapshot through resolved calls, registered handlers, jobs and possible dispatch. Unresolved sites and search limits can hide other roots. Each witness lists its call sites in order.')
    const entries = rows.slice(ctx.page.offset, end)
    const witnesses = (entries: typeof rows) => search ? [...new Set((entries as typeof search.hits).flatMap((r) => r.witnesses.flat().flatMap((h) => h.evidence_ids)))] : []
    const evidence = witnesses(entries)
    return {
      ...(search ? { unresolved: search.unresolved, evidence_ids: evidence, prune: (data) => { evidence.splice(0, evidence.length, ...witnesses(data.entries as EntryPoint[])) } } : {}),
      data: { entries, totals }, more: rows.length > end, stop_reasons: [...(search?.stops ?? []), ...(rows.length > end ? ['max_rows' as const] : [])], limitations, shrink: 'entries',
      lean: (data) => search ? (data.entries as typeof search.hits).flatMap((entry) => [
        leanRow(entry.name, entry.path, entry.line, [entry.reason, 'static']),
        ...entry.witnesses.flatMap((path, i) => path.map((hop) => leanRow(hop.type, hop.path, hop.line, [`path=${i + 1}`, hop.basis]))),
      ]) : (data.entries as EntryPoint[]).map((e) => e.reason === 'not_imported' ? leanRow(null, e.path, e.line, ['not_imported'])
        : e.kind ? leanRow(e.name, e.path, e.line, [e.kind]) : e.name === null ? leanRow(null, e.path, e.line, [e.reason]) : leanRow(e.name, e.path, e.line, [e.reason, 'not_indexed'])),
    }
  },

  find_hubs(ctx, input) {
    const by = (input.by as 'fan_in' | 'fan_out' | 'betweenness' | Metric | undefined) ?? 'fan_in', metric = (METRICS as readonly string[]).includes(by)
    const r = findHubs(ctx.db, { top: Math.min(Number(input.top ?? 10), ctx.limits.max_rows), by, minFanIn: input.min_fan_in as number | undefined, kinds: input.kinds as string[] | undefined, pathPrefix: input.path_prefix as string | undefined, includeTests: input.include_tests !== false, includeGenerated: input.include_generated === true, deadline: ctx.started + ctx.limits.timeout_ms })
    const commits = commitsOf(ctx, r.hubs.map((h) => h.id))
    const limitations = [
      'fan_in counts the distinct symbols that use one through a resolved relationship (a call, reference, import, inheritance or injection); fan_out the distinct symbols it uses. Unresolved calls count for neither, nor do imports between files, so a module ranks by uses of its module symbol alone.',
      ...generatedNote(ctx, 'hubs', input),
      // Raw measures, ranked on request; no score (FR2305).
      ...(metric ? [hasMetrics(ctx.db) ? `${by} is a raw count on the syntax tree, defined per language in docs/proofmesh/languages.md; only functions, methods and constructors it was counted for are ranked${input.min_fan_in ? `, with fan_in at least ${input.min_fan_in}` : ''}.` : METRICS_BEFORE] : []),
      ...(r.sampled !== null ? [`betweenness was computed from ${r.sampled} evenly spaced source symbols, not every one, and scaled up${r.timedOut ? ', stopping at timeout_ms' : ''}: an estimate.`] : []),
    ]
    return {
      data: { hubs: commits ? r.hubs.map((h) => ({ ...h, commits: commits.get(h.id) })) : r.hubs, by, sampled_sources: r.sampled }, stop_reasons: [...(Number(input.top ?? 10) > ctx.limits.max_rows && r.hubs.length === ctx.limits.max_rows ? ['max_rows' as const] : []), ...(r.timedOut ? ['timeout' as const] : [])], limitations, shrink: 'hubs',
      lean: (data) => (data.hubs as Hub[]).map((h) => leanRow(leanName(h), h.path, h.line, [h.kind, `fan_in=${h.fan_in}`, `fan_out=${h.fan_out}`, ...(h.betweenness !== undefined ? [`betweenness=${h.betweenness}`] : []), ...(metric ? [`${by}=${h[by as Metric]}`] : [])])),
    }
  },

  search_structure(ctx, input) {
    const scope = (input.scope ?? {}) as { reachable_from?: unknown[]; reaching?: unknown[]; importing?: string[] }
    const deadline = ctx.started + ctx.limits.timeout_ms
    const symbolRef = (r: unknown): string => {
      if (r !== null && typeof r === 'object') return symbolNamed(ctx.db, r as { name: string; path: string })
      const s = String(r)
      if (!/^sym_[0-9a-z]+$/.test(s)) return symbolByName(ctx.db, s)
      if (!ctx.db.prepare('select 1 from symbol where id = ?').get(s)) throw new ProofmeshError('NOT_FOUND', `symbol ${s} is not in snapshot ${ctx.snapshot.id}`)
      return s
    }
    // Each scope given narrows the search; together they intersect (FR1062).
    let symbols = null as Set<string> | null
    const walkNotes: string[] = []
    for (const [key, direction] of [['reachable_from', 'out'], ['reaching', 'in']] as const) {
      if (!scope[key]) continue
      const r = reachSet(ctx.db, scope[key].map(symbolRef), direction, ctx.limits.max_depth, deadline)
      symbols = symbols ? new Set([...symbols].filter((id) => r.ids.has(id))) : r.ids
      if (r.stopped) walkNotes.push(`The ${key} walk stopped at ${r.stopped === 'max_depth' ? `max_depth ${ctx.limits.max_depth}` : 'the time limit'}; symbols further away are outside the scope.`)
    }
    const files = scope.importing ? importersOf(ctx.db, scope.importing.map((p) => fileAt(ctx, p).id)) : null
    const r = searchStructure(ctx.db, ctx.store, { pattern: String(input.pattern), language: input.language as string | undefined, pathPrefix: input.path_prefix as string | undefined, symbols, files, offset: ctx.page.offset, maxRows: ctx.limits.max_rows, deadline })
    const git = JSON.parse((ctx.db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string }
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
    const noGrammar = Object.entries(r.skipped.no_grammar).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    const skippedFiles = noGrammar.reduce((n, [, c]) => n + c, 0)
    const limitations = [
      // The snapshot's captured content, never the working tree: a stale snapshot answers for what it captured (FR1065).
      `Matched against the content snapshot ${ctx.snapshot.id} captured${git.commit ? ` at commit ${git.commit.slice(0, 12)}` : ''}, not the working tree.`,
      ...walkNotes,
      ...(skippedFiles ? [`${plural(skippedFiles, 'file')} in a language with no grammar here ${skippedFiles === 1 ? 'was' : 'were'} not searched: ${noGrammar.slice(0, 5).map(([e, n]) => `${e} ${n}`).join(', ')}${noGrammar.length > 5 ? ', ...' : ''}.`] : []),
      ...Object.entries(r.failed_languages).map(([lang, why]) => `The pattern does not parse as ${lang} (${why.split('\n')[0]}), so ${lang} files were not searched.`),
      ...(r.skipped.too_large ? [`${plural(r.skipped.too_large, 'file')} over ${MAX_FILE_BYTES / 1024 / 1024} MiB ${r.skipped.too_large === 1 ? 'was' : 'were'} not parsed.`] : []),
      ...(r.skipped.over_budget ? [`${plural(r.skipped.over_budget, 'file')} past the ${MAX_SOURCE_BYTES / 1024 / 1024} MiB one search reads ${r.skipped.over_budget === 1 ? 'was' : 'were'} not searched; narrow path_prefix or the scope.`] : []),
      ...(r.stopped ? [`The search stopped at timeout_ms ${ctx.limits.timeout_ms}; total counts the matches found before it.`] : []),
    ]
    const end = ctx.page.offset + r.matches.length
    return {
      data: { matches: r.matches, totals: { matches: r.total, files_searched: r.files_searched, ...(symbols ? { scope_symbols: symbols.size } : {}), ...(files ? { scope_files: files.size } : {}) } },
      total: r.total, more: r.total > end, stop_reasons: [...(r.total > end ? ['max_rows' as const] : []), ...(r.stopped ? ['timeout' as const] : [])], limitations, shrink: 'matches',
      lean: (data) => (data.matches as StructureMatch[]).map((m) => leanRow(m.symbol ? leanName({ ...m.symbol, path: m.path }) : null, m.path, m.line, [quote(visible(m.text))])),
    }
  },

  find_rules(ctx, input) {
    if (input.subject_id !== undefined && input.path !== undefined) throw new ProofmeshError('INVALID_ARGUMENT', 'give subject_id or path, not both')
    const symbol = input.subject_id === undefined ? undefined : ctx.db.prepare('select s.id, s.kind, s.start_byte, s.end_byte, f.path from symbol s join file f on f.id = s.file_id where s.id = ?').get(input.subject_id) as { id: string; kind: string; start_byte: number; end_byte: number; path: string } | undefined
    if (input.subject_id !== undefined && !symbol) throw new ProofmeshError('NOT_FOUND', `symbol ${String(input.subject_id)} is not in snapshot ${ctx.snapshot.id}`)
    const r = findRules(ctx.db, ctx.store, { path: input.path === undefined ? undefined : String(input.path).replace(/\\/g, '/').replace(/^\.\//, ''), symbol, area: input.area as string | undefined, kinds: input.kinds as RuleKind[] | undefined, language: input.language as string | undefined, generated: generatedPaths(ctx.db), includeTests: input.include_tests === true, includeGenerated: input.include_generated === true, offset: ctx.page.offset, maxRows: ctx.limits.max_rows, deadline: ctx.started + ctx.limits.timeout_ms })
    const git = JSON.parse((ctx.db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string }
    const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`
    const limitations = [
      `Read from the content snapshot ${ctx.snapshot.id} captured${git.commit ? ` at commit ${git.commit.slice(0, 12)}` : ''}, not the working tree, and only C#, TypeScript, JavaScript and Python files.`,
      'Every rule is inferred from the shape of the code (a guard that throws or returns on a condition, a comparison with a number, constant or enum member, a declared validator) and never run: a candidate for a person to confirm, not a verified business rule. A null or type check is left out as defensive.',
      ...(input.include_tests === true ? [] : [TEST_FILTER_NOTE]),
      ...generatedNote(ctx, 'find_rules', input),
      ...(r.skipped.too_large ? [`${files(r.skipped.too_large)} over ${MAX_FILE_BYTES / 1024 / 1024} MiB ${r.skipped.too_large === 1 ? 'was' : 'were'} not read.`] : []),
      ...(r.skipped.over_budget ? [`${files(r.skipped.over_budget)} past the ${MAX_SOURCE_BYTES / 1024 / 1024} MiB one answer reads ${r.skipped.over_budget === 1 ? 'was' : 'were'} not read; narrow path, area or subject_id.`] : []),
      ...(r.stopped ? [`The scan stopped at timeout_ms ${ctx.limits.timeout_ms}; the totals count the files read before it.`] : []),
    ]
    const end = ctx.page.offset + r.rules.length
    return {
      data: { rules: r.rules, totals: r.totals },
      total: r.total, more: r.total > end, stop_reasons: [...(r.total > end ? ['max_rows' as const] : []), ...(r.stopped ? ['timeout' as const] : [])], limitations, shrink: 'rules',
      lean: (data) => (data.rules as RuleRow[]).map((x) => leanRow(x.symbol ? leanName({ ...x.symbol, path: x.path }) : null, x.path, x.line, [x.kind, x.enforcement, ...(x.target ? [`target=${quote(visible(x.target))}`] : []), quote(visible(x.text)), 'inferred'])),
    }
  },

  get_table_reach(ctx, input) {
    const tables =findTables(ctx.db, input.table as string)
    if (!tables.length) {
      const known = (ctx.db.prepare("select count(*) as n from symbol where kind = 'table'").get() as { n: number }).n
      throw new ProofmeshError('NOT_FOUND', `no table named ${String(input.table)} in snapshot ${ctx.snapshot.id} (${known} tables known; tables come from the EF Core, EF6, SQLAlchemy, Django, TypeORM and Prisma rules, from SQL table and view declarations, and from installed extensions, see "proofmesh extension list"${known ? '' : '; this snapshot has none, so the repository may need an extension for its data layer'})`, { tables_known: known })
    }
    // The whole reach is found and ordered, then paged: a cursor continues it, so max_rows cuts a page and never the search (#662).
    const reached = tables.map((t) => tableReach(ctx.db, ctx.snapshot.id, t, ctx.limits.max_depth, Number.MAX_SAFE_INTEGER))
    const total = reached.reduce((n, t) => n + t.reach.length, 0), end = ctx.page.offset + ctx.limits.max_rows, more = total > end
    const lowerBound = !reached.some((t) => t.reach.some((x) => x.basis === 'inferred'))
    // A mapped table nothing reaches most often has its production access behind a generic repository, which is not followed (FR7653), so the answer says so (#870).
    const unreached = reached.filter((t) => t.entities.length && !t.reach.length).map((t) => t.qualified_name)
    let before = 0
    for (const t of reached) { const from = before; before += t.reach.length; t.reach = t.reach.slice(Math.max(0, ctx.page.offset - from), Math.max(0, end - from)) }
    const observed = ctx.catalog.observations(ctx.repo.id, 'table')
    const safety = migrationFindings(ctx.db, ctx.store, ctx.catalog, ctx.repo.id)
    const schemas = new Map(tables.map((t) => [t.id, tableSchema(ctx.db, t, safety.timeline.get(t.qualified_name.toLowerCase()))] as const))
    const propertyOf = ctx.db.prepare("select id from symbol where kind in ('property', 'field') and qualified_name = ?")
    // Tagged columns and the endpoints reading them (#614), for the tables that have a tagged column.
    const rules = loadPiiRules(ctx.repo.root, ctx.repo.name)
    const piiStopped: string[] = []
    const pii = new Map(tables.flatMap((t) => {
      const columns = piiColumns(ctx.db, ctx.store, rules, t)
      if (!columns.length) return []
      const { readers, horizon, stopped } = piiReaders(ctx.db, ctx.store, ctx.catalog, ctx.repo.id, ctx.snapshot.id, t, columns, ctx.limits.max_depth, ctx.limits.max_rows, ctx.started + ctx.limits.timeout_ms)
      if (stopped) piiStopped.push(`${t.qualified_name}: ${stopped}`)
      return [[t.id, { columns, endpoints: readers, horizon }] as const]
    }))
    // Plans and index usage an import brought, set beside the schema (#615).
    const access = new Map(tables.flatMap((t) => { const a = planAccess(ctx.db, ctx.catalog, ctx.repo.id, t, schemas.get(t.id)); return a ? [[t.id, a] as const] : [] }))
    const tagged = (id: string, name: string) => pii.get(id)?.columns.find((c) => c.column.toLowerCase().replace(/_/g, '') === name.toLowerCase().replace(/_/g, ''))
    const data = reached.map(({ stopped_by, ...t }) => ({
      ...t,
      ...(pii.get(t.id) ? { pii: pii.get(t.id)! } : {}),
      ...(access.get(t.id) ? { access: access.get(t.id)! } : {}),
      observed: observed.filter((o) => o.subject_name === t.qualified_name || o.subject_name === t.name).map((o) => ({ source: o.source, window: { from: o.window_from, to: o.window_to }, metric: o.metric, value: o.value })),
      // Observed reads of the mapped entities' properties, per endpoint, with the property symbol when the snapshot has one.
      property_reads: ctx.catalog.propertyReads(ctx.repo.id, t.entities.map((e) => e.qualified_name)).map((r) => propertyReadRow(r, propertyOf)),
      // What DDL and migration files declare for the table, folded in migration order, with the mapped entities compared (#609); absent when none does.
      ...(schemas.get(t.id) ? { schema: { ...schemas.get(t.id)!, columns: schemas.get(t.id)!.columns.map((c) => { const p = tagged(t.id, c.name); return p ? { ...c, pii: { tags: p.tags, basis: p.basis } } : c }) } } : {}),
    }))
    const searchStopped = reached.map((t) => t.stopped_by).find((x) => x) ?? null
    // What ended this answer: the page, when rows were left for a cursor, else the search's own limit.
    const stopped = more ? 'max_rows' as const : searchStopped
    const limitations = [
      'static reach, not load',
      'Static reach only: code that reaches the table through unresolved calls, raw SQL, reflection, or configuration is missed.',
      ...(unreached.length ? [`No endpoint or job reaches ${unreached.join(', ')}. Access through a generic repository is not followed: a repository whose DbSet<T> or Set<T>() takes its own type parameter, used as Repo<Entity>, names no entity, so code that reaches the table only that way is missed, and a reader the accessors count in test code reaches no endpoint. An empty reach is not evidence that no endpoint uses the table.`] : []),
      ...(reached.some((t) => t.horizon) ? [lowerBound ? 'A limit stopped the search; the reach is a lower bound.' : 'A limit stopped the search, so the reach is incomplete.'] : []),
      // A name-matched row may not reach the table, so with one the list is neither a lower nor an upper bound.
      ...(lowerBound ? [] : ['Rows with basis inferred rest on a name match, not a resolved call chain, so they may not reach the table: the reach is a lower bound only for its observed rows.']),
      ...(data.some((t) => t.observed.length) ? ['observed in window, not load from code: observation counts come from a metrics file a person imported, not from the code.'] : []),
      ...(data.some((t) => t.property_reads.length) ? [PROPERTY_READS_NOTE] : []),
      ...(data.some((t) => 'schema' in t) ? [SCHEMA_NOTE] : []),
      ...(pii.size ? [PII_NOTE] : []),
      ...(piiStopped.length ? [`The pii readers stopped at timeout_ms ${ctx.limits.timeout_ms}, in the stage named: ${piiStopped.join('; ')}. The endpoints listed are those found before it, so the list is incomplete.`] : []),
      ...(access.size ? [ACCESS_NOTE] : []),
      ...(safety.findings.length && data.some((t) => (t.schema?.timeline ?? []).some((e) => e.findings)) ? [`A timeline entry with findings breaks a migration safety rule (get_findings lists each with its readers). ${MIGRATION_NOTE}`] : []),
    ]
    return { data: { tables: data, stopped_by: stopped }, total, more, stop_reasons: [...(more || searchStopped === 'node_budget' ? ['max_rows' as const] : []), ...(searchStopped === 'max_depth' ? ['max_depth' as const] : []), ...(piiStopped.length ? ['timeout' as const] : [])], limitations, // Cut in this order: the secondary blocks first, the reach rows and accessors, which the tool is named for, last (#796).
      paged: 'tables[].reach', shrink: ['tables[].pii.endpoints', 'tables[].pii.columns', 'tables[].access.scans', 'tables[].property_reads', 'tables[].entities', 'tables[].symbols', 'tables[].schema.timeline', 'tables[].reach', 'tables[].accessors'] }
  },

  get_property_reads(ctx, input) {
    const endpoint = input.endpoint as string | undefined, entity = input.entity as string | undefined
    if (!endpoint && !entity) throw new ProofmeshError('INVALID_ARGUMENT', 'name an endpoint, an entity, or both')
    const propertyOf = ctx.db.prepare("select id from symbol where kind in ('property', 'field') and qualified_name = ?")
    const rows = ctx.catalog.propertyReadsWhere(ctx.repo.id, { endpoint, entity })
    const reads = rows.slice(0, ctx.limits.max_rows).map((r) => propertyReadRow(r, propertyOf))
    // A property the ORM loaded that no application code was seen reading: the candidate for leaving out of a projection.
    const appRead = new Set(rows.filter((r) => r.read_kind === 'application').map((r) => `${r.endpoint}\u0000${r.entity}\u0000${r.property}`))
    const loadedNotUsed = [...new Map(rows.filter((r) => r.read_kind === 'orm' && !appRead.has(`${r.endpoint}\u0000${r.entity}\u0000${r.property}`)).map((r) => [`${r.endpoint}\u0000${r.entity}\u0000${r.property}`, { endpoint: r.endpoint, entity: r.entity, property: r.property }])).values()]
    // Mapped properties of the entity that no import mentions at all, when the snapshot knows the entity's properties.
    const unread = entity
      ? (ctx.db.prepare("select id, name from symbol where kind in ('property', 'field') and qualified_name like ? escape '\\' order by name, qualified_name, start_byte").all(`${entity.replace(/[\\%_]/g, (c) => `\\${c}`)}.%`) as Array<{ id: string; name: string }>)
          .filter((p) => !p.name.includes('.') && !rows.some((r) => r.property === p.name)).map((p) => ({ entity, property: p.name, symbol_id: p.id }))
      : []
    const limitations: string[] = [
      // An empty observed side most often means nothing was imported, so it is the first thing said (FR392).
      // With no observed rows that sentence is the whole story; the window and read_kind notes are about reads there are none of (FR1700).
      ...(rows.length ? [] : [`No imported run observed property reads for ${[endpoint, entity].filter(Boolean).join(' and ')}, so reads and loaded_not_used are empty: they come only from an instrumented run imported with proofmesh observe import, and an empty list is not evidence that nothing reads a property.`]),
      ...(rows.length ? [PROPERTY_READS_NOTE] : []),
      ...(!rows.length ? [] : rows.some((r) => r.read_kind === 'orm') ? ['ORM reads are the properties the ORM materialised or tracked, loaded but not necessarily used; application reads are what code read. loaded_not_used lists properties with ORM reads and no application read.'] : ['No import distinguished ORM reads from application reads (observations 0.3 read_kind), so every read counts as an application read.']),
      ...(entity && !unread.length && !rows.length ? ['The snapshot has no property symbols for that entity name and no import names it; check the qualified name.'] : []),
    ]
    // From an endpoint, the static side: entity properties read along resolved paths, and how it compares with what an import observed.
    const endpoints = endpoint ? (ctx.db.prepare("select id from symbol where kind = 'endpoint' and qualified_name = ?").all(endpoint) as Array<{ id: string }>).map((e) => e.id) : []
    const statics = endpoint ? staticPropertyReads(ctx.db, endpoints, ctx.limits.max_depth, 20000) : null
    const key = (entityName: string, property: string) => `${entityName}.${property}`
    // Prisma and SQLAlchemy have no resolved property reads: the columns their queries read, in the code reached from the endpoint, found by pattern (#612).
    const sites = statics && endpoints.length ? ormLoads(ctx.db, ctx.store, { deadline: ctx.started + ctx.limits.timeout_ms }) : undefined
    const columnReads = sites ? reachedColumnReads(sites.loads, statics!.depthOf) : []
    // Only application reads are compared: an ORM read is a load, not code using the property.
    const observed = new Map(rows.filter((r) => r.endpoint === endpoint && r.read_kind === 'application').map((r) => [key(r.declaring_type ?? r.entity, r.property), { entity: r.declaring_type ?? r.entity, property: r.property }]))
    const statically = new Map((statics?.reads ?? []).map((r) => [key(r.entity, r.property), { entity: r.entity, property: r.property }]))
    const comparison = statics && observed.size
      ? { both: [...statically].filter(([k]) => observed.has(k)).map(([, v]) => v), static_only: [...statically].filter(([k]) => !observed.has(k)).map(([, v]) => v), observed_only: [...observed].filter(([k]) => !statically.has(k)).map(([, v]) => v) }
      : null
    // Why static_reads is what it is (FR390): an adapter that fell back to the syntax tier left code with no endpoints and no property reads.
    const fallbacks = endpoint && !endpoints.length ? (JSON.parse((ctx.db.prepare("select value from meta where key = 'fallbacks'").get() as { value: string } | undefined)?.value ?? '{"handoffs":[]}') as { handoffs: Array<{ adapter: string; files: number; reason: string }> }).handoffs : []
    const staticAnalysis = !endpoint ? null : !endpoints.length ? (fallbacks.length ? 'not_available_in_mode' : 'no_endpoint') : statics!.stopped_by === 'max_depth' ? 'cut_by_depth' : statics!.stopped_by === 'max_rows' ? 'cut_by_rows' : 'ran'
    if (fallbacks.length) limitations.push(`Static property-read analysis is not available for this code: the syntax tier read ${fallbacks.map((f) => `${f.files} file${f.files === 1 ? '' : 's'} adapter ${f.adapter} could not analyse (${f.reason})`).join(', ')}, and the syntax tier records no endpoints and no property reads. Make the adapter available and index again, or check the endpoint's qualified name.`)
    else if (endpoint && !endpoints.length) limitations.push(`The snapshot has no endpoint named ${endpoint}, so there are no static reads; check the qualified name.`)
    if (statics?.stopped_by === 'max_depth') limitations.push(`The static traversal stopped at max_depth ${ctx.limits.max_depth}: static_reads lists the reads found within ${ctx.limits.max_depth} hops; ${statics.not_visited} symbol${statics.not_visited === 1 ? '' : 's'} one hop further ${statics.not_visited === 1 ? 'was' : 'were'} not visited, so reads in and past ${statics.not_visited === 1 ? 'it' : 'them'} are missing.`)
    if (sites?.stopped) limitations.push(`The scan of source files for Prisma, SQLAlchemy and TypeORM query sites stopped at timeout_ms ${ctx.limits.timeout_ms}; column_reads lists the sites found before it and is incomplete.`)
    if (columnReads.length) limitations.push('column_reads are the columns Prisma and SQLAlchemy queries read in code reached from the endpoint: the queries are matched from source by pattern, not resolved (a row marked inferred rests on a receiver matched by name), a query that loads the whole entity names every column (via all_columns), and a read of a column from the loaded row is not tracked. TypeORM and Entity Framework reads are in static_reads.')
    if (statics && endpoints.length) limitations.push(`Static reads are static reach, not load: properties read on any resolved path from the endpoint, an upper bound on what one request reads, and blind past the ${statics.unresolved_calls} call${statics.unresolved_calls === 1 ? '' : 's'} with no single resolved target and to reads by reflection or serialization (an entity returned whole is serialized property by property).`)
    return {
      data: { reads, loaded_not_used: loadedNotUsed, unread_mapped_properties: unread, static_reads: (statics?.reads ?? []).slice(0, ctx.limits.max_rows), column_reads: columnReads.slice(0, ctx.limits.max_rows), static_analysis: staticAnalysis, static_bound: statics ? { endpoints: endpoints.length, methods: statics.methods, unresolved_calls: statics.unresolved_calls, stopped_by: statics.stopped_by, not_visited: statics.not_visited } : null, comparison },
      stop_reasons: [...(rows.length > ctx.limits.max_rows || (statics?.reads.length ?? 0) > ctx.limits.max_rows || columnReads.length > ctx.limits.max_rows ? ['max_rows' as const] : []), ...(statics?.stopped_by === 'max_depth' ? ['max_depth' as const] : []), ...(sites?.stopped ? ['timeout' as const] : [])], limitations, shrink: ['reads', 'static_reads', 'column_reads', 'unread_mapped_properties', 'loaded_not_used'],
    }
  },
  get_orm_loads(ctx, input) {
    const r = ormLoads(ctx.db, ctx.store, { entity: input.entity as string | undefined, pathPrefix: input.path_prefix as string | undefined })
    const limitations = [
      'The load and write sides are matched from source by pattern, not resolved: TypeORM repository and manager finds and query builders ending in getMany or getOne, on a repository field annotated Repository<Entity>, getRepository(Entity) or an entity passed as the first argument; Prisma Client calls on an accessor named after a model; SQLAlchemy query, select, get and insert/update on a mapped class. Other ORMs, relations and the columns of a relation include are not seen.',
      'Entity Framework is read from the syntax tree by the C# adapter, not matched by pattern: LINQ over a DbSet, over an IQueryable a repository method or property returns, or in query syntax, ending in a materialising call (ToList, First, Single, Any, Count and their Async forms) or a foreach; writes are Add, AddRange, Update, Remove, ExecuteUpdate and ExecuteDelete on a DbSet or DbContext, and a property assigned on a tracked entity in a method that calls SaveChanges (saved is false for a write in a method that never calls it). Not seen: a generic repository (DbSet<T>), a query handed through a parameter, Include and joined tables, a column renamed in fluent configuration (HasColumnName), a call made by a method that a loop calls, and an entity with no mapped table (see the count above). Without the EF package a DbSet property of a class named *Context or deriving from DbContext is matched by name, its table is the property name, and its rows are marked inferred. A write names the members assigned anywhere in its method, and Entity Framework reads are not tracked.',
      'Reads are the entity properties the same function reads, and only TypeORM entities resolve them: a Prisma or SQLAlchemy load has reads_tracked false and its read, unread and over_fetch are not judged. A result returned whole is marked returned and not judged; one passed to another function, serialized, or read in a callee is not followed, so over_fetch can name a column the caller reads.',
      'column_reads lists the columns each query reads, as the query names them: a select, load_only or defer, a where, orderBy, order_by or filter, and every column when it has no projection (all_columns). A Prisma include or nested select of a relation is its own load of the related model; a relation filter, a raw SQL string and a column read from the loaded row are not seen. A row marked inferred has a receiver matched by name, a Prisma accessor or SQLAlchemy session in a file that does not import the ORM.',
      'Writes list the columns an insert, update, upsert or save names as object keys or keyword arguments, and a property assigned (assign) in a function that also saves. A spread, a computed key, an object built elsewhere and a delete name no column. Columns are named as the database does (a Prisma @map or a SQLAlchemy Column name) and keyed by table and column name; a column that DDL or a migration in the snapshot declares also carries its column symbol (column_symbols on a write, symbol_id on a raw_sql column), and one it does not declare has only the table and name.',
      'Raw SQL is parsed (select, insert, update, delete and WITH, with joins, aliases, subqueries and CTEs), not matched by pattern. A statement whose text is assembled at run time (concatenation, a format string, interpolation outside a Prisma tagged template, a variable) or that the parser does not understand is unresolved and counted in unresolved_sql, never guessed. A column named with no table to resolve it against has table null.',
      ...(r.unmapped_sites ? [`${r.unmapped_sites} Entity Framework site${r.unmapped_sites === 1 ? '' : 's'} name${r.unmapped_sites === 1 ? 's' : ''} an entity with no table mapped, so ${r.unmapped_sites === 1 ? 'it is' : 'they are'} not listed: no DbSet<T> property of that entity binds (the EF package is not restored) or is on a class named *Context or deriving from DbContext, and no [Table] attribute names its table. rows marked inferred rest on a DbSet matched by name or a convention table name.`] : []),
      ...([...r.loads, ...r.writes].some((x) => x.orm === 'linq2db') ? ['linq2db is read the way Entity Framework is: GetTable<T>() and ITable<T> members under LINQ, and Insert, InsertOrReplace, Update and Delete on a table or a data connection (saved is always true: they run when called). A table comes from [Table] (Name, Schema; the class name when it gives none) and its columns from [Column] (every scalar property when IsColumnAttributeRequired is false); fluent mapping (FluentMappingBuilder), a class with no [Table], a query handed through a parameter and a generic repository are not seen. Without the LinqToDB package the call or attribute is matched by name beside a using of LinqToDB and its rows are marked inferred.'] : []),
      ...(r.entities ? [] : ['The snapshot maps no TypeORM, Prisma, SQLAlchemy or Entity Framework entity, so there is nothing to match loads and writes against; raw SQL is still read.']),
    ]
    const total = r.loads.length + r.writes.length + r.raw.length, max = ctx.limits.max_rows
    return {
      data: { loads: r.loads.slice(0, max), writes: r.writes.slice(0, max), raw_sql: r.raw.slice(0, max), unresolved_sql: r.unresolved_sql, entities: r.entities },
      stop_reasons: r.loads.length > max || r.writes.length > max || r.raw.length > max ? ['max_rows'] : [], limitations, shrink: ['loads', 'writes', 'raw_sql'], total,
    }
  },
  get_query_observations(ctx, input) {
    const loads = ormLoads(ctx.db, ctx.store, {}).loads
    const r = queryObservations(ctx.db, ctx.store, ctx.catalog, ctx.repo.id, { table: input.table as string | undefined, loads })
    const patterns = queryPatterns(ctx.db, ctx.store, ctx.catalog, ctx.repo.id, { maxDepth: ctx.limits.max_depth, loads })
    const all = r.tables.flatMap((t) => [...t.queries, ...t.observed_only]), stale = all.some((q) => q.stale) || r.tables.some((t) => t.sites.some((s) => s.status === 'stale'))
    const limitations = [
      'Observed in an imported window, not load derived from code: a query that is absent ran in no imported file, or was not seen, and may still run. Nothing is fetched.',
      'Tables and columns are read from the statement text by pattern, not parsed: a comma join, a CTE name or a computed select item is not understood. Percentiles are of the spans or log entries in the file; a pg_stat_statements export has none.',
      ...(r.imports.some((i) => i.dealloc || i.overflow) ? [`A source dropped statements: ${r.imports.flatMap((i) => [...(i.dealloc ? [`${i.source} evicted ${i.dealloc} pg_stat_statements entries (dealloc)`] : []), ...(i.overflow ? [`${i.source} counted ${i.overflow.calls} calls under no MySQL digest`] : [])]).join('; ')}. A query missing from those imports may have run.`] : []),
      ...(all.some((q) => q.truncated) ? ['Truncated rows had their text cut off in the source: their tables and columns may be incomplete, and the same query in full text is a different fingerprint.'] : []),
      ...(r.imports.some((i) => !i.servers.length) ? ['Some imports record no server: statistics are per server and replicas differ, so those windows cannot be compared with another server\'s.'] : []),
      ...(r.imports.some((i) => !i.deployed.known) ? ['Some import windows have no known live commit: no imported deploy precedes them (observe import-deploys), so the static sites may describe code that was not running.'] : []),
      ...(r.imports.length ? [] : ['No query import exists for this repository: tables, queries and sites come only from `proofmesh observe import-queries`.']),
      ...(r.tables.some((t) => t.observed_only.length) ? ['observed_only queries have no code site: no span named the code and no single static ORM query has the same columns. A code path outside the indexed languages or an ORM Proofmesh does not read looks the same.'] : []),
      ...(r.tables.some((t) => t.sites.some((s) => s.status === 'static_only')) ? ['static_only sites are code that queries the table and matched no observed query in any imported window; they may well run, and a linked query is matched only from a span code attribute or a TypeORM load shape.'] : []),
      ...(stale ? ['stale rows name code whose file changed since the import (or that is outside this repository); import a new file to refresh them.'] : []),
      ...(patterns.length ? ['patterns are N+1 and unbounded-query sites: static_only ones (inferred) are ORM loads (TypeORM, Prisma, SQLAlchemy, Entity Framework) in a loop or with no take or limit that an endpoint reaches; observed ones are five or more sequential spans of one statement under one parent span; table narrows tables, not patterns. Parallel spans, and queries issued by code that spans do not name, are not counted.'] : []),
      ...(input.table && !r.tables.length ? [`No table named ${String(input.table)} is in the snapshot or in an imported query.`] : []),
    ]
    return { data: { imports: r.imports, tables: r.tables.slice(0, ctx.limits.max_rows), no_table: r.no_table.slice(0, ctx.limits.max_rows), patterns: patterns.slice(0, ctx.limits.max_rows) }, stop_reasons: r.tables.length > ctx.limits.max_rows ? ['max_rows'] : [], limitations, shrink: ['tables', 'no_table'], total: r.tables.length }
  },
  get_external_usage(ctx, input) {
    const r = externalUsage(ctx.db, { module: input.module as string | undefined, prefix: input.name_prefix as string | undefined, groupBy: (input.group_by as UsageGroup | undefined) ?? 'member', fold: input.fold_generics !== false, includeTests: input.include_tests !== false, pathPrefix: input.path_prefix as string | undefined })
    // A package imported but not installed binds no call, so it has no rows; name it and its import sites (#1076).
    const missing = r.totals.call_sites === 0 && input.module ? (ctx.db.prepare("select count(distinct a.source_id) as n from assertion a where a.type = 'imports' and a.resolution in ('unresolved', 'resolved_external') and a.source_kind = 'file' and (json_extract(a.detail, '$.package_specifier') = ? or json_extract(a.detail, '$.package_specifier') like ? || '/%')").get(String(input.module), String(input.module)) as { n: number }).n : 0
    const limitations = [
      ...(missing ? [`${input.module} is imported by ${missing} file${missing === 1 ? '' : 's'} but not installed (unresolved: dependency_missing), so its calls did not resolve; the rows marked unresolved list them by imported name. Install it and index again.`] : []),
      'Only calls that resolved to code outside the repository count: a call that did not bind, or a member reached through reflection or configuration, is not in these numbers.',
      ...(input.fold_generics !== false ? ['Closed generic instantiations are counted under their open definition, written with <…>.'] : []),
      ...(r.totals.call_sites === 0 ? ['No resolved external call matches; check the module or name prefix with find_symbols or a sample site.'] : []),
    ]
    return { data: { groups: r.rows.slice(0, ctx.limits.max_rows), totals: r.totals }, stop_reasons: r.rows.length > ctx.limits.max_rows ? ['max_rows'] : [], limitations, shrink: 'groups' }
  },
  find_query_source(ctx, input) {
    const r = findQuerySource(ctx.db, ctx.snapshot.id, ctx.catalog.notes(), String(input.sql), { maxDepth: ctx.limits.max_depth, maxRows: ctx.limits.max_rows })
    const unmatched = r.parsed.tables.filter((t) => !t.matched.length).map((t) => t.name)
    const limitations = [
      'Candidates statically reach the statement\'s tables; none is proven to issue it. Code that builds the SQL at runtime, reaches the table through an unresolved call, or uses a table no entity maps is not seen.',
      'The statement is read by pattern, not parsed: tables after FROM, JOIN, UPDATE and INTO, and columns before a comparison.',
      ...(unmatched.length ? [`No table symbol is named ${unmatched.join(', ')}: an unmapped table, or a convention the rules could not evaluate.`] : []),
      ...(r.notes.length ? [] : ['No accepted note maps a clause of this statement to the helper that writes it; a clause a helper adds cannot be found by searching source text.']),
      ...(r.considered > WEIGHED ? [`${r.considered} endpoints and jobs reach these tables; reads and helpers were weighed for the ${WEIGHED} strongest by tables and owner.`] : []),
    ]
    return { data: { parsed: r.parsed, candidates: r.candidates, considered: r.considered, notes: r.notes }, stop_reasons: r.considered > ctx.limits.max_rows ? ['max_rows'] : [], limitations, shrink: 'candidates' }
  },
  // Routed before a repository context exists; see catalogTool.
  list_repositories() { throw new ProofmeshError('INVALID_ARGUMENT', 'list_repositories answers from the catalog, not a repository snapshot') },
  list_snapshots() { throw new ProofmeshError('INVALID_ARGUMENT', 'list_snapshots answers from the catalog, not a repository snapshot') },
  list_workspaces() { throw new ProofmeshError('INVALID_ARGUMENT', 'list_workspaces answers from the catalog, not a repository snapshot') },
  // Routed before a repository context exists; see getEcosystem.
  get_ecosystem() { throw new ProofmeshError('INVALID_ARGUMENT', 'get_ecosystem answers from a workspace link file, not a repository snapshot') },
  query_set() { throw new ProofmeshError('INVALID_ARGUMENT', 'query_set answers from the current snapshots of several repositories, not one') },
  find_practice() { throw new ProofmeshError('INVALID_ARGUMENT', 'find_practice answers from the current snapshots of several repositories, not one') },
  check_conformance() { throw new ProofmeshError('INVALID_ARGUMENT', 'check_conformance answers from the current snapshots of several repositories, not one') },

  get_overview(ctx, input) {
    const o = overview(ctx.db, ctx.snapshot.id, { path: input.path as string | undefined, text: input.text as string | undefined, maxRows: ctx.limits.max_rows })
    if (input.include_clusters === true) {
      const { byPath } = fileClusters(ctx.db, ctx.snapshot.id)
      for (const child of o.children) {
        const matches = child.kind === 'directory'
          ? new Set([...byPath].filter(([path]) => path.startsWith(child.key + '/')).map(([, c]) => c))
          : [byPath.get(child.kind === 'symbol' ? o.path : child.key)]
        Object.assign(child, { clusters: [...matches].flatMap(c => c ? [{ id: c.id, label: c.label }] : []).sort((a, b) => a.id < b.id ? -1 : 1) })
      }
    }
    // Roll-ups (FR2303): the lines of the outermost counted functions summed, and the largest cyclomatic, under each child.
    if (input.include_metrics === true) {
      const files = fileMetrics(ctx.db), symbols = metricsOf(ctx.db, o.children.filter((c) => c.kind === 'symbol').map((c) => c.key))
      for (const child of o.children) {
        const m = child.kind === 'symbol' ? symbols.get(child.key) : undefined
        const under = child.kind === 'symbol' ? (m && m.lines !== 'not_available' ? [{ lines: m.lines, max_cyclomatic: m.cyclomatic as number }] : [])
          : child.kind === 'file' ? [files.get(child.key)].filter((x) => !!x) : [...files].filter(([p]) => p.startsWith(`${child.key}/`)).map(([, x]) => x)
        Object.assign(child, { metrics: under.length ? { lines: under.reduce((n, x) => n + x.lines, 0), max_cyclomatic: Math.max(...under.map((x) => x.max_cyclomatic)) } : { lines: 'not_available', max_cyclomatic: 'not_available' } })
      }
    }
    return { data: o, stop_reasons: o.omitted > 0 ? ['max_rows'] : [], shrink: 'children', limitations: input.include_metrics !== true ? [] : !hasMetrics(ctx.db) ? [METRICS_BEFORE] : ['metrics.lines sums the lines of the counted functions, methods and constructors no other counted one encloses; metrics.max_cyclomatic is the largest cyclomatic among them. A child with none counted says not_available.'] }
  },

  get_symbol(ctx, input) {
    if (input.symbol_id === undefined && input.path === undefined) throw new ProofmeshError('INVALID_ARGUMENT', 'give symbol_id or path')
    const id = input.path !== undefined ? fileAlias(ctx.db, fileAt(ctx, String(input.path)).id) : String(input.symbol_id)
    // A member of a library the repository calls: its name and what its adapter read of the library's declarations (#885).
    if (id?.startsWith('ext_')) {
      const x = ctx.db.prepare('select id, module, name, declarations from external_symbol where id = ?').get(id) as { id: string; module: string; name: string; declarations: string | null } | undefined
      if (!x) throw new ProofmeshError('NOT_FOUND', `symbol ${id} is not in snapshot ${ctx.snapshot.id}`)
      const { declarations, declaration_count } = externalDeclarations(x.declarations)
      return {
        data: { external: { id, module: x.module, name: x.name, qualified_name: `${x.module}:${x.name}`, ...(declarations ? { declarations } : {}), ...(declaration_count ? { declaration_count } : {}) } }, evidence_ids: [],
        limitations: [declarations ? `${x.module} is outside the repository: its declarations are those of the library the adapter bound calls to, and are not part of any snapshot file.` : `${x.module} is outside the repository and its adapter recorded no declarations for ${x.name} (the library has none to read, or the adapter does not record them).`],
        lean: () => [leanRow(`${x.module}:${x.name}`, null, null), ...(declarations ?? []).map((d) => leanRow(d.signature, null, null, d.doc ? [`doc=${quote(d.doc)}`] : []))],
      }
    }
    const s = ctx.db.prepare(`${SYMBOL_SQL} where s.id = ?`).get(id) as SymbolRow | undefined
    if (!s) throw new ProofmeshError('NOT_FOUND', input.path !== undefined ? `${String(input.path)} has no module symbol in snapshot ${ctx.snapshot.id}` : `symbol ${String(input.symbol_id)} is not in snapshot ${ctx.snapshot.id}`)
    // Only a hash sealed with the snapshot is answered; none is computed here from another reading of the span (FR135).
    const sealed = hasBodyHash(ctx.db)
    const navigation = generatedNavigation(ctx.catalog, ctx.repo.id, ctx.snapshot.id, s.id)
    const identity = ctx.db.prepare(`select stable_key, ${sealed ? 'body_hash' : 'null as body_hash'} from symbol where id = ?`).get(id) as { stable_key: string; body_hash: string | null }
    // What the adapter kept beside the name, such as the SCIP index's own symbol (FR441); a snapshot before format 0.11 has none.
    const detail = hasDetail(ctx.db) ? (ctx.db.prepare('select detail from symbol where id = ?').get(id) as { detail: string | null }).detail : null
    // The documentation comment (FR2341): its summary and evidence, and with include doc its lines, which the byte budget cuts from the end.
    const { doc: stored, deprecated, ...rest } = detail ? (JSON.parse(detail) as { doc?: { evidence_id: string; summary?: string }; deprecated?: string } & Record<string, unknown>) : {}
    const range = stored && (ctx.db.prepare('select object_hash, start_byte, end_byte, start_line, end_line from evidence where id = ?').get(stored.evidence_id) as { object_hash: string; start_byte: number; end_byte: number; start_line: number; end_line: number })
    const text = range && input.include === 'doc' ? ctx.store.read(range.object_hash)?.subarray(range.start_byte, range.end_byte).toString('utf8') : undefined
    const doc = stored && range ? { ...(stored.summary ? { summary: stored.summary } : {}), evidence_id: stored.evidence_id, start_line: range.start_line, end_line: range.end_line, ...(text !== undefined ? { lines: text.split(/\r?\n/) } : {}) } : undefined
    // Coverage in the full envelope only, and only when an imported report covers the file (FR2063).
    const cov = ctx.compact ? null : coverageOf(ctx.db, ctx.catalog.coverageImports(ctx.repo.id), [s.id])
    const cell = notebookLocations(ctx).forSymbol(s), commits = commitsOf(ctx, [s.id])
    // A function, method or constructor carries its metrics, each not_available where none was counted (FR2301, FR2302).
    const metrics = metricsOf(ctx.db, [s.id]).get(s.id)
    // A column symbol or an entity member that is tagged as personal data (#614).
    const pii = s.kind === 'field' || s.kind === 'property'
      ? piiOfSymbol(ctx.db, ctx.store, loadPiiRules(ctx.repo.root, ctx.repo.name), { id: s.id, kind: s.kind, qualified_name: s.qualified_name, signature: s.signature }, (name) => findTables(ctx.db, name.split('.').pop()!, true).find((t) => t.qualified_name.toLowerCase() === name.toLowerCase()))
      : undefined
    const uncounted = metrics && METRICS.some((m) => metrics[m] === 'not_available') ? [hasMetrics(ctx.db) ? 'A metric is not_available where the language has no metric mapping (docs/proofmesh/languages.md), the declaration has no body, or the parser could not read it.' : METRICS_BEFORE] : []
    return {
      data: { ...(navigation.length ? { generation: navigation } : {}), symbol: { ...withRoles(ctx.db, [s])[0]!, ...cell, ...identity, ...(Object.keys(rest).length ? { detail: rest } : {}), ...(deprecated ? { deprecated } : {}), ...(doc ? { doc } : {}), ...(commits ? { commits: commits.get(s.id) } : {}), ...(metrics ? { metrics } : {}), ...(pii ? { pii } : {}) }, ...(cov ? { coverage: coverageData(cov) } : {}) }, evidence_ids: [s.evidence_id, ...(doc ? [doc.evidence_id] : [])], ...(doc?.lines ? { shrink: 'symbol.doc.lines' } : {}),
      limitations: [...(!sealed ? ['This snapshot was sealed before body hashes existed, so body_hash is null; index again to compute it.']
        : identity.body_hash ? []
        : unreadableFiles(ctx.db).paths.includes(s.path) ? [`The content of ${s.path} was unavailable when the snapshot was sealed, so body_hash is null.`]
        : ['body_hash is null: the declaration span is no more than the name, so there is no text to hash.']), ...uncounted],
      lean: (data) => [leanRow(leanName(s), s.path, s.start_line, [s.kind, ...cellLabel(cell.notebook_cell), `stable_key=${quote(identity.stable_key)}`, ...(identity.body_hash ? [`body_hash=${identity.body_hash}`] : []),
        ...(deprecatedIds(ctx.db).has(s.id) ? [deprecated ? `deprecated=${quote(deprecated)}` : 'deprecated'] : []), ...docTag((data.symbol as { doc?: typeof doc }).doc)]), ...navigation.map((r) => leanRow(r.endpoint.name, r.endpoint.path, r.endpoint.start_line, [r.direction, `key=${quote(r.endpoint.key)}`, `producer=${quote(r.producer)}`]))],
    }
  },

  check_boundaries(ctx, input) {
    const data = checkBoundaries(ctx.db, ctx.boundaryPolicy, { from: input.from as string | undefined, to: input.to as string | undefined,
      observedOnly: input.observed_only === true, offset: ctx.page.offset, limit: ctx.limits.max_rows, deadline: ctx.started + ctx.limits.timeout_ms })
    const { stopped, ...checked } = data
    const more = stopped || ctx.page.offset + data.violations.length < data.total
    // Past the time limit the violations listed are a whole prefix of the answer, so a cursor continues after them (#1078).
    const cut = stopped ? [`The check stopped at timeout_ms ${ctx.limits.timeout_ms} after ${data.violations.length} violations${data.violations.length ? '; they are the first of the answer in its order, and the cursor continues after them' : ', before it listed any'}, so total is a lower bound.`] : []
    const next = (d: Record<string, unknown>) => { const n = (d.violations as Violation[]).length; return n ? ctx.page.offset + n : null }
    const result: Partial = { data: checked, total: stopped ? undefined : data.total, more, shrink: 'violations', stop_reasons: stopped ? ['timeout'] : more ? ['max_rows'] : [],
      ...(stopped ? { next_offset: next(checked), prune: (d) => { result.next_offset = next(d) } } : {}),
      limitations: [...cut, ...(data.status === 'no_rules' ? [noRules] : data.inferred_omitted ? [`${data.inferred_omitted} inferred violations omitted.`] : [])],
      lean: d => data.status === 'checked' ? (d.violations as Violation[]).map(violationText) :
        [data.status, ...data.rules.map(r => `${quote(r.name)} ${quote(ctx.boundaryPolicy!.source)}:${r.line}`)] }
    return result
  },

  export_graph(ctx, input) {
    const { tool, input: args } = input.query as { tool: DiagramTool; input: Record<string, unknown> }
    const format = input.format as DiagramFormat
    if (format === 'mermaid-sequence' && tool !== 'trace_paths') throw new ProofmeshError('INVALID_ARGUMENT', 'mermaid-sequence requires trace_paths')
    if ((args.snapshot_id && args.snapshot_id !== ctx.snapshot.id) || (args.repository_id && args.repository_id !== ctx.repo.id)) {
      throw new ProofmeshError('INVALID_ARGUMENT', 'the query and export must name the same repository and snapshot')
    }
    if (args.freshness === 'strict') throw new ProofmeshError('INVALID_ARGUMENT', 'export_graph reads a sealed snapshot; run the freshness check before exporting')
    const query = queryHash(tool, args)
    const cursor = typeof args.cursor === 'string' ? openCursor(ctx.dataDir, args.cursor, { tool, repo: ctx.repo.id, snapshot: ctx.snapshot.id, query }) : null
    const limits = { ...ctx.limits }
    for (const k of Object.keys(limits) as Array<keyof AppliedLimits>) limits[k] = Math.min(limits[k], (args.limits as Limits | undefined)?.[k] ?? limits[k])
    const diagram: DiagramContext = { impact: new Map(), completeness: new Map() }
    const nested = { ...ctx, diagram, limits, page: { query, offset: cursor?.offset ?? 0 }, compact: true, lean: false }
    const named = withNamedIds(ctx.db, tool, args)
    const partial = IMPL[tool](nested, named)
    const answer = envelope(nested, tool, limits, partial, [], SNAPSHOT_FRESHNESS)
    const subjects = [...((named.subject_ids as string[] | undefined) ?? [])]
    if (named.subject_id) subjects.push(String(named.subject_id))
    for (const p of (named.paths as string[] | undefined) ?? []) subjects.push(fileAt(ctx, p).id)
    if (named.path) subjects.push(fileAt(ctx, String(named.path)).id)
    const lookup = ctx.db.prepare(`select s.stable_key as key, s.name, f.path, s.start_line as line from symbol s join file f on f.id=s.file_id where s.id=?
      union all select id, path, path, 1 from file where id=?
      union all select id, name, module, null from external_symbol where id=?`)
    const graph = projectAnswer(tool, answer.data, diagram.traceEnds ?? subjects, k => {
      const row = lookup.get(k, k, k) as { key: string; name: string; path: string; line?: number } | undefined
      if (!row) throw new ProofmeshError('NOT_FOUND', `missing diagram endpoint ${k}`)
      return diagramPoint(row)
    }, diagram.impact, diagram.completeness)
    const text = renderDiagram(graph, { tool, format, direction: String(input.direction ?? 'LR'), maxNodes: Number(input.max_nodes ?? 40),
      snapshot: ctx.snapshot.id, commit: answer.snapshot!.commit ?? null, truncated: answer.completion.truncated })
    return { data: { tool, format, diagram: text }, stop_reasons: answer.completion.stop_reasons, limitations: answer.limitations }
  },

  get_relationships(ctx, input) {
    if (input.subject_id === undefined && input.path === undefined) throw new ProofmeshError('INVALID_ARGUMENT', 'give subject_id or path')
    const subject = input.path !== undefined ? fileAt(ctx, String(input.path)).id : String(input.subject_id)
    const isFile = subject.startsWith('file_'), isExternal = subject.startsWith('ext_')
    const exists = ctx.db.prepare(`select 1 from ${isFile ? 'file' : isExternal ? 'external_symbol' : 'symbol'} where id = ?`).get(subject)
    if (!exists) throw new ProofmeshError('NOT_FOUND', `${subject} is not in snapshot ${ctx.snapshot.id}`)
    // A file and its module symbol answer as one (FR090): rows of either id are the subject's.
    const alias = isExternal ? undefined : fileAlias(ctx.db, subject)
    const ids = alias ? [subject, alias] : [subject], sp = ids.map(() => '?').join(',')
    // An external symbol has no code here: only the calls into it are known.
    const direction = isExternal ? 'in' : ((input.direction as string) ?? 'both')
    // An environment variable answers who reads it and where it is set (FR2264).
    const envVar = !isFile && !isExternal ? (ctx.db.prepare("select name from symbol where id = ? and kind = 'env_var'").get(subject) as { name: string } | undefined) : undefined
    const env = envVar ? envFacts(ctx.db, [subject]).get(subject)! : undefined
    // A configuration key answers who reads it and where the repository sets it (#883).
    const config = !isFile && !isExternal && ctx.db.prepare("select 1 from symbol where id = ? and kind = 'config_key'").get(subject) ? configFacts(ctx.db).get(subject) : undefined
    const types = (input.types as string[]) ?? (env ? ['reads_env', 'defines_env'] : config ? ['reads_config', 'defines_config'] : [isFile ? 'imports' : 'calls', ...(isTypeSubject(ctx.db, subject) ? ['references'] : [])])
    // Outbound rows default to code in the repository: calls into frameworks and libraries are most of a method's calls and rarely the question.
    // Only calls into frameworks and libraries are left out by default; a type whose targets are external by nature, such as a package
    // dependency, keeps them.
    const hideExternal = !input.resolutions && !isExternal && input.include_external !== true && direction !== 'in' && types.includes('calls')
    const resolutions = (input.resolutions as string[]) ?? ['resolved', 'resolved_external', 'candidate', 'ambiguous', 'unresolved']
    const outFilter = hideExternal ? " and not (resolution = 'resolved_external' and type = 'calls')" : ''
    const tp = types.map(() => '?').join(','), rp = resolutions.map(() => '?').join(',')
    // With include_tests false, a row whose other side lives in test code is left out in SQL, so paging stays a slice of one order.
    // An importer's source is the file itself, so a file id is looked up as well as a symbol id.
    const notTest = (side: string) => input.include_tests === false ? ` and coalesce((select pm_is_test(f.path, ${rolesSql(ctx.db)}) from symbol s join file f on f.id = s.file_id where s.id = ${side}), (select pm_is_test(f.path) from file f where f.id = ${side}), 0) = 0` : ''
    type A = Sited & { origin: string; resolution: string; source_kind: string; source_id: string; target_kind: string | null; target_id: string | null; reason: string | null; detail: string | null }
    const all: Array<A & { direction: 'in' | 'out' }> = []
    // Outgoing then incoming, each by site (path, then position), then type, then id: fetching offset + cap of each keeps every page a slice of one total order.
    const offset = ctx.page.offset, cap = offset + ctx.limits.max_rows + 1
    // Ownership is recorded on the file module (FR016); every symbol in the file inherits its owners.
    const inherited = !isFile && !isExternal && direction !== 'in' && types.includes('owned_by')
      ? ctx.db.prepare(`select a.*, ${siteCols(ctx.db)} from assertion a join symbol m on m.id = a.source_id where m.kind = 'module' and m.id <> ? and m.file_id = (select file_id from symbol where id = ?) and a.type = 'owned_by' and a.resolution in (${rp})`).all(subject, subject, ...resolutions) as A[]
      : []
    // The unary plus keeps type and resolution out of the index lookup, so the index order of the site is what the query returns.
    // One index-ordered read for each id the subject answers to, so no read sorts more than the rows it returns.
    const indexed = (idx: string) => (hasSites(ctx.db) ? ` indexed by ${idx}` : '')
    const mergeInto = (rows: A[][], dir: 'in' | 'out') => {
      const seen = new Set<string>()
      return rows.flat().filter((a) => !seen.has(a.id) && seen.add(a.id)).sort((x, y) => bySite({ ...x, id: '' }, { ...y, id: '' }) || cmp(nodeKey(ctx.db, x.source_id), nodeKey(ctx.db, y.source_id)) || cmp(x.target_id ? nodeKey(ctx.db, x.target_id) : '', y.target_id ? nodeKey(ctx.db, y.target_id) : '') || cmp(x.id, y.id)).slice(0, cap).map((a) => ({ ...a, direction: dir }))
    }
    if (direction !== 'in') all.push(...mergeInto([...ids.map((id) => ctx.db.prepare(`select a.*, ${siteCols(ctx.db)} from assertion a${indexed('assertion_by_source_site')} where a.source_id = ? and +a.type in (${tp}) and +a.resolution in (${rp})${outFilter}${notTest('a.target_id')} order by ${siteOrder(ctx.db)} limit ?`).all(id, ...types, ...resolutions, cap) as A[]), inherited], 'out'))
    // Inbound: assertions that target the subject, and candidate or ambiguous calls whose candidates name it (A18). A call or reference
    // to a member the subject implements or overrides may dispatch to it, so those come too, each saying which member it named.
    // A type that implements or extends another is a subtype of it, not a call or reference that lands on it, so only a member is reached through dispatch.
    const via = !isFile && !isExternal && direction !== 'out' && !ctx.db.prepare("select 1 from symbol where id = ? and kind in ('class', 'interface', 'struct', 'enum', 'type_alias')").get(subject) ? dispatchedFrom(ctx.db, subject) : new Map<string, string>()
    const dispatched = types.filter((t) => t === 'calls' || t === 'references'), named = [...new Set([...ids, ...via.keys(), ...fileSymbols(ctx.db, isFile ? subject : alias, types)])]
    // A member the subject implements for known constructed types is called by their callers only (closed.ts). The filter follows the one list of
    // targets, so the query keeps its index on the target.
    const bound = [...via].filter(([, closed]) => closed).map(([id, closed]) => ({ id, ...meetsSql(closed, 'assertion') }))
    const vp = [...via.keys()].map(() => '?').join(','), dp = dispatched.map(() => '?').join(','), np = named.map(() => '?').join(',')
    const inbound = `select * from assertion where (target_id in (${sp}) and type in (${tp})${via.size && dispatched.length ? ` or target_id in (${vp}) and type in (${dp}) and ${nonVirtualSql('assertion')} is null${bound.map((b) => ` and (target_id <> ? or 1${b.sql})`).join('')}` : ''}) and resolution in (${rp})${notTest('assertion.source_id')} union select a.* from assertion_candidate c join assertion a on a.id = c.assertion_id where c.symbol_id in (${np}) and a.type in (${tp}) and a.resolution in (${rp})${notTest('a.source_id')}`
    const inboundParams = [...ids, ...types, ...(via.size && dispatched.length ? [...via.keys(), ...dispatched, ...bound.flatMap((b) => [b.id, ...b.params])] : []), ...resolutions, ...named, ...types, ...resolutions]
    if (direction !== 'out') {
      const byTarget = (id: string, tys: string[], only = meetsSql('')) => ctx.db.prepare(`select a.*, ${siteCols(ctx.db)} from assertion a${indexed('assertion_by_target_site')} where a.target_id = ? and +a.type in (${tys.map(() => '?').join(',')}) and +a.resolution in (${rp})${only.sql}${notTest('a.source_id')} order by ${siteOrder(ctx.db)} limit ?`).all(id, ...tys, ...resolutions, ...only.params, cap) as A[]
      const byCandidate = (id: string) => ctx.db.prepare(`select a.*, ${siteCols(ctx.db, 'a', 'c')} from assertion_candidate c${indexed('candidate_by_site')} join assertion a on a.id = c.assertion_id where c.symbol_id = ? and +a.type in (${tp}) and +a.resolution in (${rp})${notTest('a.source_id')} order by ${siteOrder(ctx.db, 'a', 'c', 'c.assertion_id')} limit ?`).all(id, ...types, ...resolutions, cap) as A[]
      all.push(...mergeInto([...ids.map((id) => byTarget(id, types)), ...(via.size && dispatched.length ? [...via].map(([id, closed]) => { const m = meetsSql(closed); return byTarget(id, dispatched, { sql: `${m.sql} and ${nonVirtualSql()} is null`, params: m.params }) }) : []), ...named.map(byCandidate)], 'in'))
    }
    const viaOf = (a: A & { direction: 'in' | 'out' }): string | undefined => {
      if (a.direction !== 'in' || !via.size) return undefined
      if (a.target_id) return via.has(a.target_id) ? a.target_id : undefined
      const names = (ctx.db.prepare('select symbol_id from assertion_candidate where assertion_id = ?').all(a.id) as Array<{ symbol_id: string }>).map((c) => c.symbol_id)
      return names.includes(subject) ? undefined : names.find((n) => via.has(n))
    }
    const rows = all.slice(offset, offset + ctx.limits.max_rows + 1)
    // FR902: inbound sites in the other members of this repository's workspaces, through the packages it builds. They follow every local row
    // in the total order, so a page reaches them only once the local rows are all listed.
    const ws = input.include_workspace === true && !isFile && !isExternal && direction !== 'out'
      ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, (w) => ({ header: w.header, limitations: w.limitations, rows: w.inbound(ids, types).filter((r) => resolutions.includes(r.resolution) && !(input.include_tests === false && isTestPath(r.source.path))) }))
      : null
    const across = ws ? ws.rows.slice(Math.max(0, offset - all.length), Math.max(0, offset + ctx.limits.max_rows + 1 - all.length)) : []
    const describe = (kind: string | null, id: string | null) => {
      if (!kind || !id) return { kind: 'none' }
      if (kind === 'symbol') { const s = ctx.db.prepare(`${SYMBOL_SQL} where s.id = ?`).get(id) as SymbolRow; return { kind: 'symbol', id, symbol_kind: s.kind, name: s.name, qualified_name: s.qualified_name, path: s.path, start_line: s.start_line } }
      if (kind === 'file') { const f = ctx.db.prepare('select path from file where id = ?').get(id) as { path: string }; return { kind: 'file', id, name: f.path.split('/').pop()!, path: f.path } }
      const x = ctx.db.prepare('select module, name, declarations from external_symbol where id = ?').get(id) as { module: string; name: string; declarations: string | null }
      return { kind: 'external', id, name: x.name, module: x.module, ...externalDeclarations(x.declarations) }
    }
    const relationships = rows.map((a) => {
      const site = siteOf(ctx.db, a.id), basis = basisOf(a)
      return {
        assertion_id: a.id, type: a.type, direction: a.direction, resolution: a.resolution, origin: a.origin, ...(basis ? { basis } : {}),
        other: a.direction === 'out' ? describe(a.target_kind, a.target_id) : describe(a.source_kind, a.source_id),
        site: { path: site.path, start_line: site.start_line, end_line: site.end_line }, reason: a.reason, detail: a.detail ? (JSON.parse(a.detail) as Record<string, string>) : null, evidence_ids: site.evidence,
        ...(viaOf(a) ? { via: { id: viaOf(a)!, qualified_name: (ctx.db.prepare('select qualified_name from symbol where id = ?').get(viaOf(a)) as { qualified_name: string }).qualified_name } } : {}),
        ...deprecatedTag(ctx.db, a.direction === 'out' ? a.target_id : a.source_id),
      } as { via?: { id: string; qualified_name: string }; repository?: Inbound['repository'] } & Record<string, unknown> & { assertion_id: string; type: string; direction: 'in' | 'out'; resolution: string; basis?: Basis; other: Record<string, unknown>; site: { path: string; start_line: number; end_line: number }; reason: string | null; detail: Record<string, string> | null; evidence_ids: string[] }
    }).concat(across.map((r) => ({
      assertion_id: r.assertion_id, type: r.type, direction: 'in' as const, resolution: r.resolution, origin: r.origin, basis: r.basis,
      other: { kind: 'symbol', id: r.source.id, symbol_kind: r.source.kind, name: r.source.name, qualified_name: r.source.qualified_name, path: r.source.path, start_line: r.source.start_line, key: r.source.key },
      site: r.site, reason: null, detail: r.detail, evidence_ids: r.evidence_ids, repository: r.repository,
    })))
    const boundaries = !isFile && !isExternal && direction !== 'out' && types.includes('calls')
      ? incomingBoundaries(ctx, subject, via)
      : NO_BOUNDARIES
    const outUnresolved: Boundary[] = relationships.filter((r) => r.resolution === 'unresolved' && r.direction === 'out').map((r) => ({ assertion_id: r.assertion_id, type: r.type, reason: r.reason!, path: r.site.path, line: r.site.start_line, from_id: subject }))
    const outGroups = direction !== 'in' && resolutions.includes('unresolved')
      ? ctx.db.prepare(`select reason, count(*) as n from assertion where source_id in (${sp}) and type in (${tp}) and resolution = 'unresolved' group by reason`).all(...ids, ...types) as Array<{ reason: string; n: number }>
      : []
    const byReason = { ...boundaries.by_reason }
    // Every matching row, by basis; an unresolved boundary is no relationship and has none.
    const counted = (from: string, params: unknown[]) => {
      const c = { observed: 0, inferred: 0, none: 0 }
      for (const r of ctx.db.prepare(`select case when x.resolution = 'unresolved' then 'none' when ${inferredSql('x')} then 'inferred' else 'observed' end as basis, count(*) as n from (${from}) x group by basis`).all(...params) as Array<{ basis: keyof typeof c; n: number }>) c[r.basis] = r.n
      return { ...c, total: c.observed + c.inferred + c.none }
    }
    const outCount = direction === 'in' ? null : counted(`select * from assertion where source_id in (${sp}) and type in (${tp}) and resolution in (${rp})${outFilter}${notTest('assertion.target_id')}`, [...ids, ...types, ...resolutions])
    const inCount = direction === 'out' ? null : counted(inbound, inboundParams)
    const inheritedBasis = byBasis(inherited.map((a) => ({ basis: basisOf(a) })))
    const outExternal = hideExternal ? (ctx.db.prepare(`select count(*) as n from assertion where source_id in (${sp}) and type = 'calls' and resolution = 'resolved_external'`).get(...ids) as { n: number }).n : 0
    const wsBasis = byBasis(ws?.rows ?? [])
    const totals = { in: (inCount?.total ?? 0) + (ws?.rows.length ?? 0), out: outCount ? outCount.total + inherited.length : 0, by_basis: { observed: (outCount?.observed ?? 0) + (inCount?.observed ?? 0) + (outCount ? inheritedBasis.observed : 0) + wsBasis.observed, inferred: (outCount?.inferred ?? 0) + (inCount?.inferred ?? 0) + (outCount ? inheritedBasis.inferred : 0) + wsBasis.inferred }, ...(boundaries !== NO_BOUNDARIES ? { boundaries_calling_name: boundaries.name_matched } : {}), ...(outExternal ? { out_external: outExternal } : {}) }
    for (const g of outGroups) byReason[g.reason] = (byReason[g.reason] ?? 0) + g.n
    const keys = types.includes('calls') ? (ctx.db.prepare(`select stable_key from symbol where id in (${sp})`).all(...ids) as Array<{stable_key:string}>).map(r => r.stable_key) : []
    const observed = runtimeCalls(ctx.catalog, ctx.repo.id, ctx.db, keys).flatMap(c => {
      const directions = []
      if (direction !== 'in' && c.from.repository_id === ctx.repo.id && keys.includes(c.from.stable_key)) directions.push('out')
      if (direction !== 'out' && c.to.repository_id === ctx.repo.id && keys.includes(c.to.stable_key)) directions.push('in')
      return directions.map(direction => ({ ...c, direction }))
    })
    const truncated = relationships.length > ctx.limits.max_rows
    const dynamicReads = env ? (ctx.db.prepare("select count(*) as n from assertion where type = 'reads_env' and resolution = 'unresolved'").get() as { n: number }).n : 0
    // A subclass or implementer the resolver could not bind (a module it has no declared dependency on this one) is no row here, and says so.
    const unboundHeritage = direction !== 'out' && !isFile && !isExternal && types.some((t) => t === 'implements' || t === 'inherits')
      ? (ctx.db.prepare(`select count(*) as n from assertion a join symbol s on s.id = ? where a.type in ('implements', 'inherits') and a.resolution = 'unresolved' and (json_extract(a.detail, '$.name') = s.name or json_extract(a.detail, '$.name') like '%.' || s.name)`).get(interfaceOf(ctx.db, subject)) as { n: number }).n : 0
    // A file over the size cap is never read, so its edges are no rows: say how many such files of the subject's language could point at it (#1032, #1041).
    const unreadPath = (ctx.db.prepare(isFile ? 'select path from file where id = ?' : 'select f.path from symbol s join file f on f.id = s.file_id where s.id = ?').get(isExternal ? '' : subject) as { path: string } | undefined)?.path
    const unreadFiles = direction !== 'out' && unreadPath && (isFile ? types.includes('imports') : types.some((t) => ['implements', 'inherits', 'calls', 'references'].includes(t))) ? excludedForSize(ctx.db, unreadPath) : 0
    // Visual Basic is read by no adapter, so a .vb implementer, subclass, caller or user of a C# symbol is no row (#1034).
    const unreadVb = direction !== 'out' && !isFile && !isExternal && types.some((t) => ['implements', 'inherits', 'calls', 'references'].includes(t))
      && !!ctx.db.prepare("select 1 from symbol s join file f on f.id = s.file_id where s.id = ? and f.language in ('csharp', 'razor')").get(subject)
      ? (ctx.db.prepare("select count(*) as n from file where path like '%.vb' collate nocase").get() as { n: number }).n : 0
    // A one-directional edge (a route exposes its action) asked in the direction it does not point is no answer: say where the rows are (#992).
    const otherWay = !isExternal && (direction === 'out' ? totals.out === 0 : direction === 'in' ? totals.in === 0 : false)
      ? (ctx.db.prepare(`select count(*) as n from assertion where ${direction === 'out' ? 'target_id' : 'source_id'} in (${sp}) and type in (${tp}) and resolution in (${rp})`).get(...ids, ...types, ...resolutions) as { n: number }).n : 0
    // The syntax tier reads no macro expansion, so a Rust trait's implementers written by `macro_rules!` are never rows.
    const rustTrait = direction !== 'out' && !isFile && !isExternal && types.includes('implements')
      && !!ctx.db.prepare("select 1 from symbol s join file f on f.id = s.file_id where s.id = ? and s.kind = 'interface' and f.path like '%.rs'").get(subject)
    // Inbound edges that act like calls (a handler is reached by dispatches_to, not calls) but were not asked for are no row here: say how many and how to list them (#1018).
    const callLike = ['dispatches_to', 'handles', 'consumes'].filter((t) => !types.includes(t))
    const callLikeIn = direction !== 'out' && !isFile && !isExternal && callLike.length
      ? (ctx.db.prepare(`select count(*) as n from assertion where target_id in (${sp}) and type in (${callLike.map(() => '?').join(',')}) and resolution in (${rp})`).get(...ids, ...callLike, ...resolutions) as { n: number }).n : 0
    // Go satisfies an interface by having its methods, so an assertion is recorded, and a struct whose method names include an interface's is an inferred match (#1013); every Go implements answer says the rest is not resolved.
    const goImplements = !isFile && !isExternal && types.includes('implements') && !!ctx.db.prepare("select 1 from symbol s join file f on f.id = s.file_id where s.id = ? and f.path like '%.go'").get(subject)
    // A VS Code service is bound by `registerSingleton(IFoo, Foo)` or `new SyncDescriptor(Foo)`; a class with no registered_as row in a repository that has such rows may be bound in a form not read (#1033).
    const diUnread = direction !== 'in' && !isFile && !isExternal && types.includes('registered_as')
      && !!ctx.db.prepare("select 1 from symbol s join file f on f.id = s.file_id where s.id = ? and s.kind = 'class' and f.path like '%.ts' and not exists (select 1 from assertion where source_id = s.id and type = 'registered_as') and exists (select 1 from assertion where type = 'registered_as' and json_extract(detail, '$.rule') = 'vscode_singleton')").get(subject)
    // Spring wires beans by @Import, @Bean methods, @EnableConfigurationProperties and AutoConfiguration.imports; none is read, so an empty answer on such a class is no evidence of none (#1093).
    const springUnread = direction !== 'in' && !isFile && !isExternal && ((r) => !!r?.content_hash && /\.(java|kt)$/.test(r.path) && /@(AutoConfiguration|Configuration|Import|Bean|EnableConfigurationProperties)\b/.test(ctx.store.read(r.content_hash)?.toString('utf8') ?? ''))(ctx.db.prepare("select f.path, f.content_hash from symbol s join file f on f.id = s.file_id where s.id = ? and s.kind in ('class', 'interface', 'method')").get(subject) as { path: string; content_hash: string | null } | undefined)
    // A C# facade call whose body names a DI registration method but yields no registration is left unfollowed, so a registered_as or injects answer may miss it (#1243).
    const facadeUnfollowed = !isFile && !isExternal && types.some((t) => t === 'registered_as' || t === 'injects')
      ? (ctx.db.prepare("select count(*) as n from assertion where type = 'registered_as' and resolution = 'unresolved' and json_extract(detail, '$.rule') = 'di_facade'").get() as { n: number }).n : 0
    // A view's renderer a controller reaches through a name the walk cannot follow is an unresolved row on the action, not on the view (#1254).
    const rendersUnfollowed = direction !== 'out' && !isExternal && types.includes('renders')
      ? unresolvedRendersNear(ctx.db, (ctx.db.prepare(isFile ? 'select path from file where id = ?' : 'select f.path from symbol s join file f on f.id = s.file_id where s.id = ?').get(subject) as { path: string } | undefined)?.path ?? '') : 0
    // An injects answer with no rows on a class that is fetched through a generic accessor call (Get<T>(), Resolve<T>()) names that way in: the container is read, not the constructor (#1254).
    const accessorFetched = direction !== 'out' && !isFile && !isExternal && types.includes('injects') && totals.in === 0
      ? ((cls) => cls ? (ctx.db.prepare("select distinct f.content_hash from assertion a join symbol s on s.id = a.source_id join file f on f.id = s.file_id where a.target_id = ? and a.type = 'references' and f.path like '%.cs'").all(subject) as Array<{ content_hash: string | null }>)
        .filter((f) => f.content_hash && new RegExp(`\\b(?:Get|Resolve|GetService|GetRequiredService|GetInstance)<[^<>()]*\\b${cls.name.replace(/\W/g, '')}\\b[^<>()]*>\\s*\\(`).test(ctx.store.read(f.content_hash)?.toString('utf8') ?? '')).length : 0)(ctx.db.prepare("select name from symbol where id = ? and kind = 'class' and exists (select 1 from file f where f.id = symbol.file_id and f.path like '%.cs')").get(subject) as { name: string } | undefined) : 0
    const limitations = [
      ...(rendersUnfollowed ? [unresolvedRendersNote(rendersUnfollowed)] : []),
      // A lean row carries no reason text, so an unresolved renders row's reason is a note (#1272).
      ...(ctx.lean ? [...new Set(relationships.filter((r) => r.type === 'renders' && r.resolution === 'unresolved' && r.detail?.why).map((r) => String(r.detail!.why)))].slice(0, 3) : []),
      ...(types.includes('injects') && direction !== 'out' && totals.in === 0 && !accessorFetched && !isFile && !isExternal && ctx.db.prepare("select 1 from symbol s join file f on f.id = s.file_id where s.id = ? and s.kind in ('class', 'interface') and f.path like '%.cs'").get(subject) ? ['An injects answer with no rows is no evidence the class is unused: a service fetched through an accessor (a property or method on a component) is not followed.'] : []),
      ...(accessorFetched ? [`No injects row arrives at this class, but ${accessorFetched} file${accessorFetched === 1 ? '' : 's'} that use${accessorFetched === 1 ? 's' : ''} it call${accessorFetched === 1 ? 's' : ''} a generic accessor (Get<T>(), Resolve<T>()) with it as the type argument: it is fetched from the container there, not injected through a constructor, and that is no injects row.`] : []),
      ...(facadeUnfollowed ? [`${facadeUnfollowed} call${facadeUnfollowed === 1 ? '' : 's'} to a generic registration facade could not be followed to a DI registration (an unresolved registered_as row names the step), so registered_as and injects rows here may be incomplete.`] : []),
      ...(springUnread ? ['Spring wiring read here is a stereotype-annotated class, a @Bean method of a configuration class, constructor and @Autowired injection, @Import class literals and the classes META-INF/spring/*.AutoConfiguration.imports and spring.factories name, in Java and Kotlin; a @Conditional* annotation is shown as the row\'s condition and never evaluated. Component scanning of unannotated classes is not read, so no registered_as or injects row here is not evidence that the class is unregistered or not injected.'] : []),
      ...(diUnread ? ['No registered_as row for this class, but this repository registers services with registerSingleton: a registration written other than `registerSingleton(IFoo, Foo)` or `registerSingleton(IFoo, new SyncDescriptor(Foo))` (through a variable, a helper or `services.set`) is not read, so none listed is not evidence of none.'] : []),
      ...(goImplements ? ['Go implements rows come from a `var _ I = &T{}`, `T{}` or `(*T)(nil)` assertion naming the pair, and from a struct whose methods (value or pointer receiver) include every method name of an interface in the repository: that row is inferred, a name match that does not compare signatures or the methods an embedded type promotes (rule go_method_set). An interface that constrains a type or embeds one it cannot name, and one whose only method has a very common name (more than 40 structs have it, such as String or Error), are not matched, and any other implementation is not resolved, so the implementers and interfaces listed may be incomplete (and none listed is no evidence of none).'] : []),
      ...(callLikeIn ? [`${callLikeIn} more inbound ${callLike.join(', ')} edge${callLikeIn === 1 ? '' : 's'} reach${callLikeIn === 1 ? 'es' : ''} this symbol but ${callLikeIn === 1 ? 'is' : 'are'} not in the types asked (${types.join(', ')}); pass types [${[...types, ...callLike].map((t) => `"${t}"`).join(', ')}] to list ${callLikeIn === 1 ? 'it' : 'them'}.`] : []),
      ...(otherWay ? [direction === 'out' ? `No ${types.join(' or ')} row leaves this symbol, but ${otherWay} arrive${otherWay === 1 ? 's' : ''} at it (a route exposes its action, not the reverse); pass direction in or both to list ${otherWay === 1 ? 'it' : 'them'}.` : `No ${types.join(' or ')} row arrives at this symbol, but ${otherWay} leave${otherWay === 1 ? 's' : ''} it; pass direction out or both to list ${otherWay === 1 ? 'it' : 'them'}.`] : []),
      ...(unreadFiles ? [`${unreadFiles} file${unreadFiles === 1 ? '' : 's'} over the size cap ${unreadFiles === 1 ? 'is' : 'are'} excluded from the index and cannot be checked; ${unreadFiles === 1 ? 'it' : 'they'} may ${isFile ? 'import this file' : 'implement or use this symbol'}.`] : []),
      ...(unreadVb ? [`${unreadVb} Visual Basic (.vb) file${unreadVb === 1 ? ' is' : 's are'} not indexed; implementers, subclasses, callers and users there are not listed.`] : []),
      ...(rustTrait ? ['Impls of this trait that a macro_rules! invocation generates are not read, so the implementers listed may be incomplete.'] : []),
      ...(unboundHeritage ? [`${unboundHeritage} unresolved implements or inherits site${unboundHeritage === 1 ? ' names' : 's name'} this symbol's name but could not be bound to it (often a module with no declared dependency on this one), so the implementers and subclasses listed may be incomplete.`] : []),
      ...(env ? [`${envVar!.name} is read at ${env.reads} site${env.reads === 1 ? '' : 's'} by ${env.readers} symbol${env.readers === 1 ? '' : 's'} and defined at ${env.defined} place${env.defined === 1 ? '' : 's'} in the repository${env.undefined_in_repository ? '; it is undefined_in_repository, so it must come from the environment the code runs in' : ''}${env.unread ? '; it is unread by any literal-name read in code' : ''}.`] : []),
      ...(config ? [`${config.name} is read at ${config.reads} site${config.reads === 1 ? '' : 's'} by ${config.readers} symbol${config.readers === 1 ? '' : 's'} and defined at ${config.defined} place${config.defined === 1 ? '' : 's'} in the repository${config.undefined_in_repository ? '; it is undefined_in_repository, so it must come from configuration the repository does not hold (user secrets, the host, a vault)' : ''}${config.unread ? '; no read in code names it or its section' : ''}.`] : []),
      ...(dynamicReads ? [`${dynamicReads} read${dynamicReads === 1 ? '' : 's'} in this snapshot name${dynamicReads === 1 ? 's' : ''} its variable dynamically (dynamic_name) and could also read this one.`] : []),
      // Lean rows leave the boundaries out, so its note counts those calling the subject's name and says how to list them.
      ...(boundaries.count ? [`${boundaries.count} unresolved call site${boundaries.count === 1 ? '' : 's'} in this snapshot ${boundaries.count === 1 ? 'has an unknown target and may call' : 'have unknown targets and may call'} this symbol${ctx.lean ? `, ${boundaries.name_matched} by its name; envelope compact lists them` : boundaries.items.length < boundaries.count ? `; listed first are the ${boundaries.name_matched} that call its name${boundaries.name_matched > boundaries.items.length ? ` (${boundaries.items.length} fit)` : ''}, then the nearest others by path` : ''}.`] : []),
      ...(outExternal ? [`${outExternal} outbound call${outExternal === 1 ? '' : 's'} to code outside the repository (frameworks and libraries) ${outExternal === 1 ? 'is' : 'are'} left out; pass include_external true to list them.`] : []),
      ...(via.size && direction !== 'out' ? [`Inbound rows include calls and references to the ${via.size} member${via.size === 1 ? '' : 's'} this symbol implements or overrides, each marked with ${ctx.lean ? 'dispatch' : 'via'}: they reach this symbol only when the runtime type is its own.`] : []),
      ...(inherited.length ? ['Ownership is recorded on the file module; the owned_by rows are the owners of this symbol\'s file.'] : []),
      ...(isExternal ? ['The subject is an external symbol: only resolved calls into it are listed, and a closed generic is a separate external symbol from its open definition.'] : []),
      ...(input.include_tests === false ? [`Rows whose other side is test code were left out: ${TEST_RECOGNISED}.`] : []),
      ...(observed.length ? [absenceNote, ...(observed.length > ctx.limits.max_rows ? [`Showing ${ctx.limits.max_rows} of ${observed.length} observed calls.`] : [])] : []),
      ...leanReferencesNote(ctx, types),
      ...(direction !== 'out' && !isFile && !isExternal ? conventionalHandlerNote(ctx.db, ids) : []),
      ...(ws ? [...ws.limitations, ...mismatchNotes(ws.rows), ...(ws.rows.length ? ['Rows from other repositories carry their repository and commit; their ids and evidence ids are of that repository\'s snapshot.'] : [])] : []),
    ]
    return {
      data: { ...(observed.length ? { observed_calls: observed.slice(0, ctx.limits.max_rows) } : {}), relationships: relationships.slice(0, ctx.limits.max_rows), boundaries: boundaries.items, totals, ...(ws ? { workspace: ws.header } : {}), ...(env ? { env_var: env } : {}) },
      // The envelope's evidence is this snapshot's; a row of another repository lists its own.
      evidence_ids: [...new Set(relationships.slice(0, ctx.limits.max_rows).filter((r) => !r.repository).flatMap((r) => r.evidence_ids))].sort(byKey((i) => evidenceKey(ctx.db, i))),
      unresolved: { scope: 'query', items: [...boundaries.items, ...outUnresolved], count: boundaries.count + outGroups.reduce((n, g) => n + g.n, 0), by_reason: byReason },
      stop_reasons: truncated ? ['max_rows'] : [], more: relationships.length > ctx.limits.max_rows, limitations, shrink: ['relationships', 'boundaries', 'observed_calls'],
      // One row per site: the other side's name at the call, import or reference line, tagged with what a plain row would hide (FR096).
      lean: (data) => (data.relationships as typeof relationships).map((r) => {
        const o = r.other as { kind: string; symbol_kind?: string; name?: string; qualified_name?: string; path?: string }
        const name = o.kind === 'symbol' ? leanName({ kind: o.symbol_kind, name: o.name!, qualified_name: o.qualified_name, path: o.path }) : o.kind === 'file' ? o.path! : o.name ?? r.detail?.callee ?? r.detail?.specifier ?? null
        return leanRow(name, r.site.path, r.site.start_line, [
          // A query that mixes directions or types says which each row is, as the JSON rows' direction and type fields do.
          ...(direction === 'both' ? [r.direction] : []), ...(types.length > 1 ? [r.type] : []), ...(r.via ? ['dispatch'] : []), ...(o.kind === 'external' ? ['external'] : []),
          ...(r.resolution === 'unresolved' ? [`unresolved:${r.reason}`] : r.resolution === 'candidate' || r.resolution === 'ambiguous' ? [r.resolution] : []),
          ...(r.basis === 'inferred' ? ['inferred'] : []), ...(r.detail?.condition ? [`when ${r.detail.condition}`] : []), ...(r.deprecated ? ['deprecated'] : []), ...(r.repository ? [repoTag(r.repository)] : []),
        ])
      }).concat(((data.observed_calls ?? []) as typeof observed).map(c => {
        const other = c.direction === 'out' ? c.to : c.from
        return leanRow(other.name, other.path, other.start_line, [c.direction, 'runtime', `count=${c.count}`, c.source, c.window.from, c.window.to, ...(c.stale ? ['stale'] : []), ...(c.also_static ? ['also_static'] : [])])
      })),
    }
  },

  trace_paths(ctx, input) {
    // FR1261: with include_workspace, an end may be a symbol of another member of this repository's workspaces, by its id there, and a path
    // crosses repositories through their sealed package_symbol links (FR901). The files stay open for the answer's making.
    return input.include_workspace === true ? withWorkspace(ctx.catalog, ctx.repo, ctx.snapshot, ctx.db, (ws) => tracePaths(ctx, input, ws)) : tracePaths(ctx, input, null)
  },

  read_evidence(ctx, input) {
    const ids = input.evidence_ids as string[]
    const notebooks = notebookLocations(ctx)
    const evidence = ids.map((id) => {
      const e = ctx.db.prepare('select e.*, f.path from evidence e join file f on f.id = e.file_id where e.id = ?').get(id) as Record<string, any> | undefined
      if (!e) throw new ProofmeshError('NOT_FOUND', `evidence ${id} is not in snapshot ${ctx.snapshot.id}`)
      const { integrity, content } = ctx.store.verify(e.object_hash)
      const cell = integrity.status === 'verified' && content && e.path.toLowerCase().endsWith('.ipynb') ? notebooks.locate(e.object_hash, e.start_byte, e.end_byte, content) : undefined
      return {
        id, path: e.path, start_line: e.start_line, end_line: e.end_line, start_byte: e.start_byte, end_byte: e.end_byte, object_hash: e.object_hash,
        ...(cell ? { notebook_cell: cell.address, cell_text: cell.source } : {}),
        source_kind: e.source_kind, extractor: e.extractor, extractor_version: e.extractor_version, analysis_mode: e.analysis_mode,
        integrity, text: integrity.status === 'verified' && content ? content.subarray(e.start_byte, e.end_byte).toString('utf8') : null,
      }
    })
    return { data: { evidence }, evidence_ids: ids, shrink: 'evidence' }
  },

  // FR1180: a symbol's card in one request, so a reader sees its proof without four round trips. Read-only; every part is what
  // get_symbol, get_relationships and read_evidence answer, each object verified once per request.
  get_symbol_card(ctx, input) {
    // The card shows the symbol as Observatory opens it; its metrics and commits are get_symbol's.
    const { metrics: _m, commits: _c, ...symbol } = IMPL.get_symbol(ctx, { symbol_id: input.symbol_id }).data.symbol as SymbolRow & Record<string, unknown>
    const verified = new Map<string, ReturnType<EvidenceStore['verify']>>()
    const verify = (hash: string) => { if (!verified.has(hash)) verified.set(hash, ctx.store.verify(hash)); return verified.get(hash)! }
    const evidenceRow = (id: string) => ctx.db.prepare('select e.*, f.path from evidence e join file f on f.id = e.file_id where e.id = ?').get(id) as Record<string, any>
    const decl = evidenceRow((ctx.db.prepare('select evidence_id from symbol where id = ?').get(symbol.id) as { evidence_id: string }).evidence_id)
    const d = verify(decl.object_hash)
    const declaration = {
      id: decl.id, path: decl.path, start_line: decl.start_line, end_line: decl.end_line, object_hash: decl.object_hash, extractor: decl.extractor, extractor_version: decl.extractor_version,
      analysis_mode: decl.analysis_mode, integrity: d.integrity, text: d.integrity.status === 'verified' && d.content ? d.content.subarray(decl.start_byte, decl.end_byte).toString('utf8') : null,
    }
    // A row's call site: the whole lines of the cited span, at most CARD_CONTEXT_LINES, with the span's character offsets in them;
    // no text when the object fails its integrity check, so the lens says why rather than showing unverified source.
    const cited = (id: string | undefined) => {
      if (!id) return null
      const e = evidenceRow(id), v = verify(e.object_hash)
      const site = { id, path: e.path as string, start_line: e.start_line as number, end_line: e.end_line as number, integrity: v.integrity }
      if (v.integrity.status !== 'verified' || !v.content) return { ...site, context: null }
      // Buffer.lastIndexOf counts a negative offset from the end, so a span at the file's first byte starts its line there.
      const c = v.content, from = e.start_byte === 0 ? 0 : c.lastIndexOf(10, e.start_byte - 1) + 1
      let to = e.end_byte, lines = 0
      while (to < c.length && c[to] !== 10) to++
      for (let i = from; i < to; i++) if (c[i] === 10 && ++lines >= CARD_CONTEXT_LINES) { to = i; break }
      const before = c.subarray(from, e.start_byte).toString('utf8'), span = c.subarray(e.start_byte, Math.min(e.end_byte, to)).toString('utf8')
      return { ...site, context: { start_line: e.start_line as number, text: c.subarray(from, to).toString('utf8'), highlight: [before.length, before.length + span.length] } }
    }
    const types = (input.types as string[] | undefined) ?? ['calls']
    const offset = (input.offset as number | undefined) ?? 0
    const notes = new Set<string>()
    let more = false
    const side = (direction: 'in' | 'out') => {
      if (input.direction && input.direction !== direction) return null
      const r = IMPL.get_relationships({ ...ctx, page: { ...ctx.page, offset } }, { subject_id: symbol.id, direction, types, include_external: true })
      for (const l of r.limitations ?? []) notes.add(l)
      more ||= !!r.more
      const d = r.data as { relationships: Array<Record<string, unknown> & { evidence_ids: string[] }>; totals: { in: number; out: number } }
      const total = d.totals[direction]
      return { rows: d.relationships.map((row) => ({ ...row, evidence: cited(row.evidence_ids[0]) })), total, next_offset: offset + d.relationships.length < total ? offset + d.relationships.length : null }
    }
    const incoming = side('in'), outgoing = side('out')
    return {
      data: { symbol, declaration, incoming, outgoing },
      evidence_ids: [decl.id, ...[incoming, outgoing].flatMap((s) => s?.rows.flatMap((r) => r.evidence_ids) ?? [])],
      stop_reasons: more ? ['max_rows'] : [], limitations: [...notes, ...(more ? ['Each side lists its first rows; pass direction and its next_offset as offset for the rest.'] : [])],
      // A row that does not fit max_bytes is cut from the end of each side; next_offset still counts from what was listed.
      shrink: ['outgoing.rows', 'incoming.rows'],
      prune: (data) => { for (const s of [data.incoming, data.outgoing] as Array<{ rows: unknown[]; total: number; next_offset: number | null } | null>) if (s) s.next_offset = offset + s.rows.length < s.total ? offset + s.rows.length : null },
    }
  },
}
/** Most lines of source a card row carries of its call site. */
const CARD_CONTEXT_LINES = 8

/** What impact_completeness says about candidate edges: for the changed symbols that followed them, and for those that did not (FR209). */
const inferredNotesFor = (done: Array<{ follow: { on: boolean; asked: boolean }; sites: { followable: number; capped: number } }>): string[] => {
  const group = (on: boolean) => done.filter((d) => d.follow.on === on)
  const sum = (list: typeof done) => ({ followable: list.reduce((n, d) => n + d.sites.followable, 0), capped: list.reduce((n, d) => n + d.sites.capped, 0) })
  const followed = group(true)
  return [...(followed.length ? inferredNotes({ on: true, asked: followed.some((d) => d.follow.asked) }, sum(followed), followed.length) : []), ...inferredNotes({ on: false, asked: group(false).some((d) => d.follow.asked) }, sum(group(false)), 0)]
}

type CochangeRow = Partner & { of: string; status: 'not_changed' }
/**
 * FR2023: the partners of the files a diff touches that it does not change, from the history up to base, so the change under review
 * does not vote on what usually changes with it.
 */
function cochangesOf(root: string, base: string, baseDb: Database.Database, diff: ReturnType<typeof diffLines>): { rows: CochangeRow[]; notes: string[] } {
  const touched = new Set([...diff.head.keys(), ...diff.base.keys(), ...diff.renamed.keys(), ...diff.renamed.values()])
  const subjects = new Map<string, { id: string; path: string }>()
  for (const p of touched) {
    const f = baseDb.prepare('select id, path from file where path = ?').get(diff.renamed.get(p) ?? p) as { id: string; path: string } | undefined
    if (f) subjects.set(f.path, f)
  }
  const history = readHistory(root, base)
  const r = partners(baseDb, history, [...subjects.values()], DEFAULT_THRESHOLDS, (p) => isTestFile(baseDb, p))
  const rows = r.rows.flatMap((s) => s.partners.filter((p) => !touched.has(p.path)).map((p): CochangeRow => ({ ...p, of: s.path, status: 'not_changed' })))
    .sort((a, b) => b.degree - a.degree || b.shared - a.shared || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.of < b.of ? -1 : 1))
  return { rows, notes: historyNotes(history, DEFAULT_THRESHOLDS, r.bulk) }
}

/** Whether a snapshot analyses a path. */
const indexed = (db: Database.Database, p: string) => !!db.prepare("select 1 from file where path = ? and disposition = 'indexed'").get(p)

/** An index job run by the ordinary CLI in its own process, so a crash cannot take the server down; the job row carries its progress. */
function startIndex(ctx: Ctx, rev?: string): { id: string; created: boolean } {
  const job = ctx.catalog.requestJob(ctx.repo.id, 'tool')
  // A commit indexed for impact_completeness leaves the current snapshot as it was.
  if (job.created) spawn(process.execPath, [cliPath(), '--data-dir', ctx.dataDir, 'index', ctx.repo.id, '--job', job.id, ...(rev ? ['--rev', rev, '--keep-current'] : [])], { detached: true, stdio: 'ignore' }).unref()
  return job
}

/** The CLI entry beside this module's package, found by walking up, so jobs run the same build that serves the request. */
export function cliPath(): string {
  if (process.env.PROOFMESH_CLI) return process.env.PROOFMESH_CLI
  for (let dir = import.meta.dirname; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'bin', 'proofmesh.mjs')
    if (fs.existsSync(candidate)) return candidate
  }
  throw new ProofmeshError('INTERNAL_ERROR', 'cannot find the proofmesh CLI to run the index job')
}
