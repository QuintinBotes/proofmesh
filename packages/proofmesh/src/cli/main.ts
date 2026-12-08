import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { asProofmeshError, ProofmeshError, storedMessage } from '../core/errors.js'
import { compileCacheDir, resolveDataDir } from '../core/paths.js'
import { MAX_LIMITS } from '../core/limits.js'
import { Catalog, initDataDir, lastIndexFailure, LEASE_OWNER, noSnapshot, type IndexJob } from '../meshstore/catalog.js'
import { snapshotFile } from '../meshstore/snapshot.js'
import { activeViewPort, announceViewPort } from './view-port.js'
import { runVerificationCommand } from './verification.js'
import { indexCoverage } from '../scip/coverage.js'
import { runScip } from '../scip/run.js'
import { readSarif } from '../sarif/read.js'
import { runAdvisories } from './advisories.js'
import { gitOptions, sameRepository } from '../indexer/discovery.js'
import { NO_SCOPE, normalizeScope } from '../indexer/scope.js'
import { runWorkspaceLink } from './workspace-link.js'
import { runServices } from './services.js'
import { runDocs } from './docs.js'
import { sha256File } from '../core/hash.js'
import { normalizedDumpChunks, openSnapshot, settleCompactions } from '../meshstore/snapshot.js'
import { indexRepository, testMs } from '../indexer/coordinator.js'
import { watch } from '../indexer/watch.js'
import { BUILT_IN, Registry, registryFor } from '../indexer/languages.js'
import { runKit } from '../conformance/kit.js'
import { terrainPayload } from '../query/terrain-payload.js'
import { EvidenceStore } from '../evidence/store.js'
import { duplicateGroups } from '../query/duplicates.js'
import { registerTestFilter } from '../query/tests.js'
import { producerCommand } from './producer.js'
import { runTool, treeFreshness } from '../query/tools.js'
import { EMBEDDINGS } from '../query/semantic.js'
import { serveHttp, serveStdio, toolProfiles } from '../mcp/server.js'
import { startViewServer } from '../http/server.js'
import { galaxyFor } from '../query/galaxy.js'
import { fingerprint, readNotes } from '../query/notes.js'
import { convertOtlp } from '../observations/otlp.js'
import { observe } from './observe.js'
import { runDiscover } from './discover.js'
import { runTests } from './tests.js'
import { runCompleteness } from './completeness.js'
import { heapLimitMb, needsHeap, runUnderHeap, stopWithOuterProcess } from './host-heap.js'
import { runClone } from './clone.js'
import { offerDeps, runDeps } from './deps.js'
import { runBundle } from './bundle.js'
import { backup, restore } from './backup.js'
import { exportSnapshot, importSnapshot } from '../meshstore/transfer.js'
import { runGc } from './gc.js'
import { runTrail } from './trail.js'
import { runGraphExport } from './graph-export.js'
import { versionLine, versionText, warnIfStale } from './build-info.js'
import { runMcpConfig } from './mcp-config.js'
import { registerBoundaries, runBoundaryCheck } from './boundaries.js'
import { runConventions } from './conventions.js'
import { runClients } from './clients.js'
import { weakestCapability, type CensusRow } from '../indexer/census.js'
import { countLabel, duration, phaseLabel, progressReporter, stageTimer } from './progress.js'

export const VERSION = '0.1.0'
// The CLI's own status call takes the largest byte budget; a larger inventory is cut, not refused (#1095).
const STATUS_LIMITS = { limits: { max_bytes: MAX_LIMITS.max_bytes } }
const SNAPSHOT_USAGE = 'usage: proofmesh snapshot pin <id> | snapshot unpin <id> | snapshot export <repository> [--snapshot <id>] --out <file> [--include-source] [--writer NAME] | snapshot import <repository> <file>'
const MCP_USAGE = 'mcp [--editor] [--http [--port P]]           MCP server on stdio, or Streamable HTTP on loopback with a bearer token; --editor enables session-scoped TypeScript edits; [--tools P[,P]] lists tool profiles other than core (data, claims, extra, all, evidence); --tools agent lists five core tools with short schemas'
const USAGE = `proofmesh ${VERSION}: a code graph that shows its work

Usage: proofmesh [--data-dir DIR] <command>
  init                              create the data directory
  repo add <path> [--name N]        register a repository
  repo list                         registered repositories: id, name, root, trust
  repo config <repo> --adapter <id> --memory-mb <n>   set the memory budget of an adapter for this repository (default half of this machine's memory, 8 to 32 GB)
  repo config <repo> [--include <glob>]... [--exclude <glob>]... | --clear   index only the paths that match an include and no exclude (globs from the repository root; * ? ** only); the scope is part of snapshot identity, and .proofmesh/config holds the same lists for a team
  repo move <repo> <new-path>       re-root a registered repository at another working tree of the same git repository
  repo trust <repo> --build-evaluation   allow build logic to run for this repository: C# build evaluation while indexing, and scip run indexers
  repo untrust <repo>               revoke that trust
  repo boundaries <repo> [<file> | --clear]   register or print architecture rules
  check <repo> [--since BASE] [--observed-only] [--baseline FILE | --write-baseline FILE] [--json]
  repo conventions <repo> [<file> | --clear]   job bases, flag keys and team enums only the repository can name (data, runs nothing)
  repo clients <repo> [<file.yaml> | --clear]   register in-house HTTP and messaging wrappers, as the repository's .proofmesh/clients.yaml does (data, runs nothing)
  extension add <file> [--adapter csharp]   install a rules extension for every repository (runs its code)
  extension add packages/proofmesh-embeddings/index.mjs --adapter embeddings   install the optional local embedding search (downloads a 23 MB model once, here)
  extension list | extension remove <file> [--adapter csharp]
  adapter add <entry> --id ID --extension .EXT=LANGUAGE [--extension ...] [--config NAME ...]   install an adapter for another language (runs its code)
  adapter list | adapter remove <id>
  adapter check <id or entry> --fixture <dir> [--expected <file>] [--json]   run the public conformance kit
  scip add <repository> <index.scip> [--name N]   name a SCIP index you produced; Proofmesh reads it and never runs an indexer
  scip run <repository> [--language L] [--container IMAGE@sha256:...] [--module-cache DIR] [--timeout S] [--max-memory MB]   run a pinned indexer (scip-go, scip-java, rust-analyzer) in a disposable copy; only for a repository trusted for build evaluation
  scip list <repository> | scip remove <repository> <name>
  sarif add <repository> <file.sarif> [--name N]   import the findings a data-flow analyser (CodeQL, Opengrep, ...) wrote as SARIF 2.1.0; Proofmesh runs no analyser
  sarif list <repository> | sarif remove <repository> <name>
  advisories add <repository> <file> [--name N]   import OSV advisories (a list, or osv-scanner --format json output) and class each by what the code reaches; Proofmesh downloads nothing
  advisories list <repository> | advisories remove <repository> <name>
  workspace add <name> <repository>... [--registry <repository>:<path>]   group repositories into an ecosystem; links and the overview are per workspace; --registry names the file a member lists its service callers in
  workspace list | workspace remove <name> [<repository>...]
  services check <workspace | repository> [<otlp.json>...] [--json]   verify the declared service identity map (.proofmesh/services.yaml) and list the OTLP service names it cannot map, unknown_service and clashes; exits 1 on a bad declaration or clash
  workspace link <name>   seal the cross-repository link file of the workspace's current snapshots (A7, A28)
  observe convert --from otlp-json <file>   convert a local trace export to observations JSON
  observe import <repository> <file.json> [--sample-rate R] | observe list <repository> | observe validate <file.json>   import runtime observations (schemas/observations/0.4) to show beside static reach
  observe import-metrics <repository> <file> --format otlp-metrics|prometheus [--source NAME] [--from T --to T]   import Resilience4j or Polly breaker and retry metrics, mapped to services by the identity map; nothing is fetched
  observe import-queries <repository> <file> --format otlp-json|pg-stat-statements|mysql-digest|slow-log [--source NAME] [--server NAME] [--from T --to T]   import database query observations from a trace export, a pg_stat_statements or MySQL digest export or a slow-query log, linked to tables and code; nothing is fetched
  observe import-plans <repository> <file> [--source NAME] [--server NAME] [--from T --to T]   import a PostgreSQL auto_explain log (text or JSON): sequential scans per statement fingerprint, filter columns only, never a literal; nothing is fetched
  observe import-index-usage <repository> <file> --format pg-stat|mysql-unused-indexes [--source NAME] [--server NAME] [--from T --to T]   import a pg_stat_user_indexes or pg_stat_user_tables export (JSON or CSV) or MySQL sys.schema_unused_indexes rows, shown in get_table_reach's access section
  observe import-deploys <workspace | repository> <file.json | file.csv> [--source NAME]   import (service, env, commit, deployed_at) deployment events, mapped through the service identity map; nothing is fetched
  observe import <repository> <report> --format lcov|cobertura|jacoco|go-cover [--source NAME] [--test NAME] [--strip-prefix P]   import a coverage report a test run wrote, to show beside static test reach; Proofmesh runs no test (observe validate takes --format too)
  discover --anchor <repository> [--org ORG] [--limit N] [--json]   rank related GitHub repositories by this one's evidence, through read-only gh queries
  docs <repository> --out <dir>   render the architecture and API of the current snapshot as Markdown (architecture.md, api.md), every line cited at file:line, gaps listed as limits; no model, local files
  deps suggest <repository> [--org ORG] [--limit N] [--json]   the source repositories of the dependencies and services outside the workspace, read offline from metadata on disk (node_modules, the NuGet, Cargo and Maven caches, site-packages), ranked by the sites that reach them; services come from the service identity map or an org (inferred)
  deps decline <repository> <owner/repo>   stop suggesting one
  deps add <owner/repo> --into <dir> [--from <repository>] [--workspace NAME]   gh repo clone with your own credentials, register, index, add to the workspace and re-link; the only command that clones a suggestion
  clone <owner/repo> --into <dir> [--add [--workspace NAME]]   gh repo clone one repository, and optionally register it
  verification enable|disable      allow agents to prepare verification recipes here (off by default; D07)
  verification approve <vr_id>     approve one prepared recipe, once, after reading its binding
  verification run <vr_id> [--container IMAGE]   the host-side launcher: run an approved recipe in a disposable copy of the snapshot
  notes add <dir> | notes sync | notes list | notes accept <id>   curated memory notes
  bundle export <repository> --out <dir.pmb> [--query <json>]... [--include-source]   portable evidence bundle; source only with consent
  export <repository> --format graphml|csv|facts --out PATH (graphml and facts: a file; csv: a new directory, not a .csv name) [--path-prefix PATH] [--snapshot ID]   stream snapshot symbols and relationships; facts is JSON Lines, one assertion per line with all of its evidence
  export <repository> --format entities|utopia --out PATH [--workspace NAME] [--since EXPORT|SNAPSHOT] [--include-names]   incremental JSON Lines of stable-keyed entities and contract links for an organisational knowledge graph; counts only unless .proofmesh/export.yaml (or --include-names) lets names and paths out
  export <repository> --query JSON --format mermaid|dot|mermaid-sequence [--max-nodes N]   print a query diagram
  bundle check <dir.pmb>            verify a bundle offline, with no data directory
  backup <dir> | restore <dir> --into <data-dir>   consistent copy of the data directory, verified on restore
  gc [--keep N] [--records-days D] [--dry-run]   retire old snapshots and unreferenced evidence, never current, pinned or linked ones; delete query records, with their subjects, and session trail entries recorded more than D days ago (default 30)
  trail on <repo> | trail off <repo>   record the session trail of Claude Code sessions in this repository, and the subjects of each MCP query by its session (off by default): the paths and symbol ids they search, open, change and claim, never source text
  trail record | trail purge [--session <id>]   append trail entries (JSON lines on stdin; the plugin does this) | delete one session's trail and query subjects, or all
  snapshot pin <id> | snapshot unpin <id>
  snapshot export <repository> [--snapshot <id>] --out <file> [--include-source] [--writer NAME]   write a snapshot built here, with a manifest of its commit, adapters and file hashes, and optional source
  snapshot import <repository> <file>   start from a snapshot built elsewhere for the same commit: verified against its hashes, the adapters here and the working tree, refused when anything does not match, and never over a snapshot the repository has
  mcp-config [--client claude-code|codex|cursor|vscode|gemini] [--scope project|user] [--write [<file>]]   print the client registration; --write adds it to the client's project file, keeping its other servers
  index <repository-id or path> [--rev <commit-ish>] [--no-wait] [--allow-partial] [--timings] [--warm]   capture, analyse, seal, and publish a snapshot; --timings prints the milliseconds each stage took; --warm keeps the TypeScript and C# adapters running for the repository's next index (it leaves after 15 idle minutes); --rev indexes a commit without touching the working tree; one index per repository at a time: a second waits, or with --no-wait exits INDEX_IN_PROGRESS; progress on stderr
  watch <repository> [--interval S] [--quiet-ms MS] [--poll]   keep the snapshot current; --poll ignores file notifications
  cquery add|deps|status <repository>   import and query a configured Bazel graph
  generates add|status <repository>   import and inspect a generated-source mapping
  duplicates <repository> [--min-tokens N] [--json]   list exact duplicate declarations in the current snapshot
  hotspots <repository> [--level file|symbol] [--json]   the files or symbols that changed in the most commits of the last 365 days of git history, each with its dependents
  history <repository> <path | path#name> [--json]   the commits that changed a file or symbol, newest first, followed through moves and renames
  completeness <repository> <base>[..<head>] [--depth N] [--static-only] [--format lean|json|markdown|sarif|github] [--max-bytes N]   every symbol the change made and what calls, implements, references or imports it, each changed, tested, covered (by an imported coverage report) or neither; markdown is a pull request report cut to --max-bytes (default 60000), sarif one result per dependent neither changed nor tested, github workflow annotations and the report appended to $GITHUB_STEP_SUMMARY; --json is --format json; indexes a side with no snapshot and waits; exits 0 when no dependent is neither, 1 when one is (or with --static-only is only covered), 2 on a usage error or unknown commit
  completeness <repository> --branches [--depth N] [--json]   the local branches with commits the checked-out one lacks, ranked by blast radius (changed symbols with a dependent neither changed nor tested), then by changed symbols shared with the other branches; local refs only
  tests <repository> <path | path#name> [--json]   the tests that reach a file or symbol, how each is known and its chain; exits 0 when one executes it, 1 when none does, 2 on a usage error or unknown subject
  tests <repository> --changed <base>[..<head>] [--depth N] [--json]   each test file that reaches a changed symbol or one of its dependents, once, sorted; exits 0 when answered, 3 when it may miss tests (each reason on stderr as # incomplete:), 2 on a usage or index failure
  status [repository] [--json] [--fresh [--session-head]]   inventory and coverage of the current snapshot, and index jobs queued or running; --fresh compares the working tree with it and starts nothing
  ${MCP_USAGE}
  view [--port P] [--no-open]       Observatory on loopback
  debug dump --normalized <snapshot-id>`

function take(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  if (i < 0) return undefined
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}
function has(args: string[], flag: string): boolean {
  const i = args.indexOf(flag)
  if (i >= 0) args.splice(i, 1)
  return i >= 0
}

export async function main(argv: string[]): Promise<number> {
  const args = [...argv]
  const dataDirFlag = take(args, '--data-dir')
  const dataDir = resolveDataDir(dataDirFlag)
  const [cmd, ...rest] = args
  if (cmd && cmd !== 'mcp' && cmd !== 'trail' && cmd !== 'version' && cmd !== '--version' && cmd !== '-v') warnIfStale()
  try {
    switch (cmd) {
      case 'init': {
        const { created } = initDataDir(dataDir)
        console.log(`${created ? 'initialized' : 'already initialized'} ${dataDir}`)
        return 0
      }
      case 'notes': {
        const catalog = Catalog.open(dataDir)
        try {
          if (rest[0] === 'add' && rest[1]) { console.log(`notes directory added: ${catalog.addNoteSource(rest[1], os.userInfo().username)}; run proofmesh notes sync`); return 0 }
          if (rest[0] === 'sync') {
            const r = catalog.syncNotes(readNotes)
            console.log(`${r.notes} notes synced`)
            for (const p of r.problems) console.error(`skipped ${p}`)
            return r.problems.length ? 1 : 0
          }
          if (rest[0] === 'list') {
            for (const n of catalog.notes()) console.log(`${n.id}  ${n.kind}  ${n.fingerprint ? `accepted by ${n.accepted_by ?? 'file'}` : 'unaccepted'}  ${n.title}`)
            return 0
          }
          if (rest[0] === 'accept' && rest[1]) {
            const repo = catalog.resolveRepository(take([...rest.slice(2)], '--repository'))
            const snapshot = catalog.currentSnapshot(repo.id)
            if (!snapshot) throw noSnapshot(catalog, repo.id)
            const note = catalog.notes().find((n) => n.id === rest[1])
            if (!note) throw new ProofmeshError('NOT_FOUND', `no note ${rest[1]}; run proofmesh notes sync first`)
            const db = openSnapshot(catalog, snapshot)
            try { catalog.acceptNote(note.id, fingerprint(db, note.refs), os.userInfo().username) } finally { db.close() }
            console.log(`note ${note.id} accepted against snapshot ${snapshot.id}`)
            return 0
          }
          throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh notes add <dir> | notes sync | notes list | notes accept <id>')
        } finally {
          catalog.close()
        }
      }
      case 'extension': {
        const opts = [...rest]
        const adapter = take(opts, '--adapter') ?? 'csharp'
        const catalog = Catalog.open(dataDir)
        try {
          if (opts[0] === 'add' && opts[1]) {
            const e = catalog.addExtension(adapter, opts[1], os.userInfo().username)
            if (adapter === EMBEDDINGS) {
              // Not an adapter's rules: the optional search extension (#435). Its model is downloaded here, by this command, never at query time.
              const run = spawnSync(process.execPath, [e.path, 'install', dataDir], { stdio: 'inherit' })
              if (run.status !== 0) { catalog.removeExtension(adapter, e.path); throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', 'the embeddings extension could not install its model, so it was not registered') }
              console.log(`extension registered for search_concepts mode semantic: ${e.path} (sha256 ${e.sha256.slice(0, 16)}). It runs with your permissions on each semantic search. Remove it with: proofmesh extension remove ${e.path} --adapter ${EMBEDDINGS}`)
              return 0
            }
            console.log(`extension installed for the ${adapter} adapter: ${e.path} (sha256 ${e.sha256.slice(0, 16)}) by ${e.added_by} at ${e.added_at}`)
            console.log('It runs inside that adapter with your permissions whenever any repository is indexed. Remove it with: proofmesh extension remove ' + e.path)
            return 0
          }
          if (opts[0] === 'remove' && opts[1]) {
            const n = catalog.removeExtension(adapter, opts[1])
            console.log(n ? `extension removed from the ${adapter} adapter` : 'no such extension was installed')
            return 0
          }
          if (opts[0] === 'list') {
            const all = catalog.extensions()
            if (!all.length) console.log('no extensions installed')
            for (const e of all) console.log(`${e.adapter_id}  ${e.path}  sha256 ${e.sha256.slice(0, 16)}  by ${e.added_by} at ${e.added_at}`)
            return 0
          }
          throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh extension add <file> [--adapter csharp] | extension list | extension remove <file> [--adapter csharp]')
        } finally {
          catalog.close()
        }
      }
      case 'adapter': {
        const opts = [...rest]
        const catalog = Catalog.open(dataDir)
        try {
          if (opts[0] === 'add' && opts[1]) {
            const entry = opts[1]
            const id = take(opts, '--id')
            const extensions: Record<string, string> = {}, configNames: string[] = []
            for (let e = take(opts, '--extension'); e; e = take(opts, '--extension')) {
              const m = /^(\.[A-Za-z0-9_+-]+)=([a-z][a-z0-9-]*)$/.exec(e)
              if (!m) throw new ProofmeshError('INVALID_ARGUMENT', `--extension takes .EXT=LANGUAGE, such as .rb=ruby; got ${e}`)
              extensions[m[1]!.toLowerCase()] = m[2]!
            }
            for (let c = take(opts, '--config'); c; c = take(opts, '--config')) configNames.push(c)
            if (!id || !/^[a-z][a-z0-9-]*$/.test(id)) throw new ProofmeshError('INVALID_ARGUMENT', '--id takes a lower-case name, such as ruby')
            if (BUILT_IN.some((b) => b.id === id)) throw new ProofmeshError('INVALID_ARGUMENT', `${id} is a built-in adapter`)
            if (!Object.keys(extensions).length) throw new ProofmeshError('INVALID_ARGUMENT', 'name at least one --extension the adapter analyses')
            const others = new Registry([...BUILT_IN, ...registryFor(dataDir).specs.filter((s) => !BUILT_IN.includes(s) && s.id !== id)])
            for (const ext of Object.keys(extensions)) {
              const owner = others.owner(ext)
              if (owner) throw new ProofmeshError('INVALID_ARGUMENT', `${ext} is analysed by the ${owner.id} adapter`)
            }
            const a = catalog.installAdapter({ id, entry, extensions, configNames }, os.userInfo().username)
            console.log(`adapter ${a.id} installed: ${a.entry} (sha256 ${a.sha256.slice(0, 16)}) by ${a.added_by} at ${a.added_at}`)
            console.log('Installing an adapter is trusting its code: it runs with your permissions whenever a repository with its files is indexed.')
            console.log(`It runs only while the file keeps that hash. Its capabilities are unverified until it passes: proofmesh adapter check ${a.id} --fixture <dir>`)
            return 0
          }
          if (opts[0] === 'remove' && opts[1]) {
            console.log(catalog.removeAdapter(opts[1]) ? `adapter ${opts[1]} removed` : `no adapter ${opts[1]} was installed`)
            return 0
          }
          if (opts[0] === 'list') {
            const all = catalog.installedAdapters()
            if (!all.length) console.log(`no adapters installed; the built-in ones are ${BUILT_IN.map((b) => b.id).join(', ')}`)
            for (const a of all) {
              const verdict = !a.kit ? 'unverified' : a.kit.sha256 !== a.sha256 ? 'unverified (changed since its check)' : a.kit.passed ? `passed the conformance kit at ${a.kit.checked_at}` : `failed the conformance kit at ${a.kit.checked_at}: ${a.kit.failed.join(', ')}`
              console.log(`${a.id}  ${Object.entries(a.extensions).map(([e, l]) => `${e}=${l}`).join(',')}  ${a.entry}  sha256 ${a.sha256.slice(0, 16)}  ${verdict}`)
            }
            return 0
          }
          if (opts[0] === 'check' && opts[1]) {
            const fixture = take(opts, '--fixture'), expectedFile = take(opts, '--expected'), json = has(opts, '--json')
            if (!fixture) throw new ProofmeshError('INVALID_ARGUMENT', 'name the fixture directory to check the adapter on: --fixture <dir>')
            const installed = catalog.installedAdapters().find((a) => a.id === opts[1])
            const builtIn = BUILT_IN.find((b) => b.id === opts[1])
            const extensions: Record<string, string> = {}, configNames: string[] = []
            for (let e = take(opts, '--extension'); e; e = take(opts, '--extension')) { const [ext, language] = e.split('='); if (ext && language) extensions[ext.toLowerCase()] = language }
            for (let c = take(opts, '--config'); c; c = take(opts, '--config')) configNames.push(c)
            const subject = installed ? { id: installed.id, entry: installed.entry, extensions: installed.extensions, configNames: installed.configNames }
              : builtIn ? { id: builtIn.id, entry: builtIn.entry() ?? '', extensions: builtIn.extensions, configNames: [] }
              : { id: take(opts, '--id') ?? 'candidate', entry: opts[1], extensions, configNames }
            if (!subject.entry) throw new ProofmeshError('INVALID_ARGUMENT', `the ${opts[1]} adapter is not available here`)
            const expected = expectedFile ? JSON.parse(fs.readFileSync(expectedFile, 'utf8')) : undefined
            const result = await runKit(subject, fixture, expected)
            if (installed) catalog.recordKit(installed.id, { passed: result.passed, checked_at: new Date().toISOString(), sha256: installed.sha256, checks: result.checks.length, failed: result.checks.filter((c) => !c.passed).map((c) => c.id) })
            if (json) console.log(JSON.stringify(result, null, 2))
            else {
              for (const c of result.checks) console.log(`${c.passed ? 'pass' : 'FAIL'}  ${c.id}  ${c.detail}`)
              console.log(result.passed ? `${subject.id} passes the conformance kit on ${fixture}` : `${subject.id} fails the conformance kit; its capabilities may not be called supported (FR072)`)
            }
            return result.passed ? 0 : 1
          }
          throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh adapter add <entry> --id ID --extension .EXT=LANGUAGE [--config NAME] | adapter list | adapter remove <id> | adapter check <id or entry> --fixture <dir> [--expected <file>]')
        } finally {
          catalog.close()
        }
      }
      case 'observe': {
        if (rest[0] === 'convert') {
          const opts = rest.slice(1)
          if (take(opts, '--from') !== 'otlp-json' || opts.length !== 1) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh observe convert --from otlp-json <file>')
          const result = convertOtlp(opts[0]!)
          console.log(JSON.stringify(result.observations, null, 2))
          console.error(`${result.unnamed} unnamed spans, ${result.unknownParents} missing parents`)
          return 0
        }
        const catalog = Catalog.open(dataDir)
        try { return observe(catalog, [...rest], take) } finally { catalog.close() }
      }
      case 'scip': {
        const opts = [...rest]
        const catalog = Catalog.open(dataDir)
        try {
          if (opts[0] === 'add' && opts[1] && opts[2]) {
            const repo = catalog.repository(opts[1]), file = path.resolve(opts[2])
            const name = take(opts, '--name') ?? path.basename(file).replace(/\.scip$/, '')
            if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new ProofmeshError('INVALID_ARGUMENT', `--name takes letters, digits, dots, dashes and underscores; got ${name}`)
            if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
            // A27: each covered file's hash as the tree stands now, on the assumption that the person just built the index from it.
            // The index is read a document at a time, so naming a very large one holds no more than one document (FR164).
            let covered: ReturnType<typeof indexCoverage>
            try { covered = indexCoverage(file, repo.root) } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a SCIP index: ${(e as Error).message}`) }
            const { files, missing, tool } = covered
            const s = catalog.addScip(repo.id, { name, path: file, sha256: sha256File(file), tool, files }, os.userInfo().username)
            console.log(`SCIP index ${s.name} named for ${repo.name}: ${Object.keys(s.files).length} files covered${missing ? `, ${missing} of its documents ${missing === 1 ? 'names' : 'name'} no file in the repository` : ''}; produced by ${s.tool || 'an unnamed indexer'}; by ${s.added_by} at ${s.added_at}`)
            console.log('Proofmesh reads it at every index and never runs an indexer. Files no semantic adapter covers get its symbols and references while they keep their content as of now; after an edit a file falls back to its usual adapter until you produce the index again and add it again.')
            return 0
          }
          if (opts[0] === 'run' && opts[1]) {
            const language = take(opts, '--language'), container = take(opts, '--container'), moduleCache = take(opts, '--module-cache'), timeout = take(opts, '--timeout'), memory = take(opts, '--max-memory')
            const number = (flag: string, v: string | undefined, max: number) => { if (v === undefined) return undefined; const n = Number(v); if (!/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(n) || n > max) throw new ProofmeshError('INVALID_ARGUMENT', `${flag} takes a whole number from 1 to ${max}; got ${v.length > 40 ? `${v.slice(0, 40)}...` : v}`); return n }
            catalog.close()
            const ran = await runScip(dataDir, opts[1], { ...(language ? { language } : {}), ...(container ? { container } : {}), ...(moduleCache ? { moduleCache } : {}), ...(timeout ? { timeoutS: number('--timeout', timeout, 86400)! } : {}), ...(memory ? { maxMemoryMb: number('--max-memory', memory, 1048576)! } : {}) })
            for (const r of ran) {
              console.log(`SCIP index ${r.name} named: ${r.files} files covered; produced by ${r.indexer} ${r.version} (sha256 ${r.digest}) under grant ${r.grantId}; its log is ${r.log}`)
              if (r.isolation === 'process') console.log('The indexer ran in a disposable copy as a plain process: time, memory and output were limited, and network and filesystem policy were not enforced. Use --container <image@sha256:...> for isolation.')
            }
            console.log('Facts from it are recorded as trusted_build. Index the repository to use it; revoking the grant (proofmesh repo untrust) sends its files back to their usual tier.')
            return 0
          }
          if (opts[0] === 'remove' && opts[1] && opts[2]) {
            const repo = catalog.repository(opts[1])
            console.log(catalog.removeScip(repo.id, opts[2]) ? `SCIP index ${opts[2]} removed from ${repo.name}` : `${repo.name} has no SCIP index named ${opts[2]}`)
            return 0
          }
          if (opts[0] === 'list' && opts[1]) {
            const repo = catalog.repository(opts[1]), all = catalog.scipIndexes(repo.id)
            if (!all.length) console.log(`no SCIP indexes named for ${repo.name}`)
            for (const s of all) {
              const state = !fs.existsSync(s.path) ? 'missing' : sha256File(s.path) !== s.sha256 ? 'changed since it was added' : 'current'
              console.log(`${s.name}  ${s.path}  ${Object.keys(s.files).length} files  ${s.tool}  ${state}  by ${s.added_by} at ${s.added_at}${s.run ? `  run by proofmesh: ${s.run.indexer} ${s.run.version} sha256 ${s.run.digest}, grant ${s.run.grant_id}, ${s.run.isolation}` : ''}`)
            }
            return 0
          }
          throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh scip add <repository> <index.scip> [--name N] | scip run <repository> [--language L] [--container IMAGE@sha256:...] [--module-cache DIR] [--timeout S] [--max-memory MB] | scip list <repository> | scip remove <repository> <name>')
        } finally {
          catalog.close()
        }
      }
      case 'sarif': {
        const opts = [...rest], named = take(opts, '--name')
        const catalog = Catalog.open(dataDir)
        try {
          if (opts[0] === 'add' && opts[1] && opts[2]) {
            const repo = catalog.repository(opts[1]), file = path.resolve(opts[2])
            const name = named ?? path.basename(file).replace(/\.sarif(\.json)?$/, '')
            if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new ProofmeshError('INVALID_ARGUMENT', `--name takes letters, digits, dots, dashes and underscores; got ${name}`)
            if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
            const snapshot = catalog.currentSnapshot(repo.id)
            if (!snapshot) throw noSnapshot(catalog, repo.id)
            const db = openSnapshot(catalog, snapshot)
            const paths = new Set<string>()
            let read: ReturnType<typeof readSarif>
            try {
              const indexed = db.prepare("select 1 from file where path = ? and disposition = 'indexed'")
              read = readSarif(file, repo.root, (rel) => !!indexed.get(rel))
              for (const finding of read.findings) {
                paths.add(finding.path)
                for (const step of finding.flow?.steps ?? []) if (step.path && indexed.get(step.path)) paths.add(step.path)
              }
            } finally { db.close() }
            const files = Object.fromEntries([...paths].map((p) => {
              const file = path.join(repo.root, p)
              if (!fs.existsSync(file)) return [p, '']
              const real = fs.realpathSync(file)
              const rel = path.relative(repo.root, real)
              const inside = rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
              return [p, inside && fs.statSync(real).isFile() ? sha256File(real) : '']
            }))
            const s = catalog.addSarif(repo.id, { name, path: file, sha256: sha256File(file), ...read, files }, os.userInfo().username)
            console.log(`SARIF file ${s.name} imported for ${repo.name}: ${s.findings.length} finding${s.findings.length === 1 ? '' : 's'} attached from ${s.tools.join(', ') || 'no run'}; by ${s.added_by} at ${s.added_at}`)
            if (s.unattached.length) console.log(`${s.unattached.length} result${s.unattached.length === 1 ? '' : 's'} not attached:\n${s.unattached.map((u) => `  ${u.uri || '(no location)'}${u.line ? `:${u.line}` : ''} ${u.rule}: ${u.reason}`).join('\n')}`)
            console.log('Proofmesh runs no analyser. Each finding is shown on the innermost symbol at its line; after an edit to its file it is stale until you import a new SARIF file.')
            return 0
          }
          if (opts[0] === 'remove' && opts[1] && opts[2]) {
            const repo = catalog.repository(opts[1])
            console.log(catalog.removeSarif(repo.id, opts[2]) ? `SARIF file ${opts[2]} removed from ${repo.name}` : `${repo.name} has no SARIF file named ${opts[2]}`)
            return 0
          }
          if (opts[0] === 'list' && opts[1]) {
            const repo = catalog.repository(opts[1]), all = catalog.sarifImports(repo.id)
            if (!all.length) console.log(`no SARIF files imported for ${repo.name}`)
            for (const s of all) console.log(`${s.name}  ${s.path}  ${s.findings.length} findings, ${s.unattached.length} not attached  ${s.tools.join(', ')}  by ${s.added_by} at ${s.added_at}`)
            return 0
          }
          throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh sarif add <repository> <file.sarif> [--name N] | sarif list <repository> | sarif remove <repository> <name>')
        } finally {
          catalog.close()
        }
      }
      case 'cquery': case 'generates': return producerCommand(dataDir, cmd, rest)
      case 'duplicates': {
        const opts = [...rest], json = has(opts, '--json'), hasMinimum = opts.includes('--min-tokens'), minimum = Number(take(opts, '--min-tokens') ?? (hasMinimum ? NaN : 30))
        if (opts.length !== 1 || !Number.isSafeInteger(minimum) || minimum < 1) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh duplicates <repository> [--min-tokens N] [--json]')
        const catalog = Catalog.open(dataDir)
        try {
          const repo = catalog.repository(opts[0]!), snapshot = catalog.currentSnapshot(repo.id)
          if (!snapshot) throw noSnapshot(catalog, repo.id)
          const db = openSnapshot(catalog, snapshot)
          try {
            registerTestFilter(db)
            const result = duplicateGroups(db, new EvidenceStore(dataDir), { min_tokens: minimum }, 0, Infinity)
            if (json) console.log(JSON.stringify(result))
            else if (result.status === 'no_body_hash') console.log('Index the repository again to compute body hashes.')
            else for (const group of result.groups) {
              console.log(`${group.hash}  ${group.members} members, ${group.tokens} tokens`)
              for (const s of group.symbols) console.log(`  ${s.path}:${s.line}  ${s.name}`)
            }
          } finally { db.close() }
        } finally { catalog.close() }
        return 0
      }
      case 'advisories': return runAdvisories(dataDir, rest, take)
      case 'services': {
        const opts = [...rest], json = has(opts, '--json'), catalog = Catalog.open(dataDir)
        try { return runServices(catalog, opts, json) } finally { catalog.close() }
      }
      case 'hotspots': {
        // FR2006: find_hotspots' rows, lean text or its JSON answer.
        const opts = [...rest], json = has(opts, '--json'), level = take(opts, '--level') ?? 'file'
        if (opts.length !== 1 || !['file', 'symbol'].includes(level)) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh hotspots <repository> [--level file|symbol] [--json]')
        const catalog = Catalog.open(dataDir)
        const repo = (() => { try { return catalog.repository(opts[0]!) } finally { catalog.close() } })()
        const env = runTool(dataDir, 'find_hotspots', { repository_id: repo.id, level, ...(json ? {} : { envelope: 'lean' }) })
        console.log(json ? JSON.stringify(env, null, 2) : env.text)
        return 0
      }
      case 'history': {
        // FR2045: get_history's rows, lean text or its JSON answer; path#name is a symbol of that file.
        const opts = [...rest], json = has(opts, '--json')
        if (opts.length !== 2) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh history <repository> <path | path#name> [--json]')
        const [file, name] = opts[1]!.split('#') as [string, string | undefined]
        const catalog = Catalog.open(dataDir)
        const repo = (() => { try { return catalog.repository(opts[0]!) } finally { catalog.close() } })()
        const env = runTool(dataDir, 'get_history', { repository_id: repo.id, ...(name ? { subject_id: { name, path: file } } : { path: file }), ...(json ? {} : { envelope: 'lean' }) })
        console.log(json ? JSON.stringify(env, null, 2) : env.text)
        return 0
      }
      case 'docs': return runDocs(dataDir, rest, take)
      case 'discover': return runDiscover(dataDir, rest, take, has)
      case 'tests': return runTests(dataDir, rest, take, has)
      case 'completeness': return runCompleteness(dataDir, rest, take, has)
      case 'deps': return await runDeps(dataDir, rest, take, has, os.userInfo().username, (id) => main([...(dataDirFlag ? ['--data-dir', dataDirFlag] : []), 'index', id]))
      case 'clone': return runClone(dataDir, rest, take, has, os.userInfo().username)
      case 'verification':
        return runVerificationCommand(dataDir, rest)
      case 'workspace': {
        const opts = [...rest]
        const catalog = Catalog.open(dataDir)
        try {
          const registry = opts[0] === 'add' ? take(opts, '--registry') : undefined
          if (opts[0] === 'add' && opts[1] && (opts[2] || registry)) {
            if (!/^[A-Za-z0-9._-]+$/.test(opts[1])) throw new ProofmeshError('INVALID_ARGUMENT', `a workspace name takes letters, digits, dots, dashes and underscores; got ${opts[1]}`)
            const members = opts.slice(2).map((r) => catalog.repository(r))
            // --registry <repository>:<path>: the file, relative to that member's root, that lists the callers it grants (A7).
            const granted = registry === undefined ? undefined : { repo: catalog.repository(registry.slice(0, Math.max(0, registry.indexOf(':')))), path: registry.slice(registry.indexOf(':') + 1) }
            if (granted && (!granted.path || path.posix.isAbsolute(granted.path) || granted.path.includes('\\') || granted.path.split('/').some((s) => s === '..' || s === '.' || s === ''))) throw new ProofmeshError('INVALID_ARGUMENT', `--registry takes <repository>:<path relative to its root>, such as orders:.contoso/api-clients.yaml; got ${registry}`)
            if (granted && !members.some((m) => m.id === granted.repo.id) && !catalog.workspaces().find((w) => w.name === opts[1])?.members.includes(granted.repo.id)) throw new ProofmeshError('INVALID_ARGUMENT', `${granted.repo.name} is not a member of workspace ${opts[1]}; add it before naming its registry`)
            catalog.addToWorkspace(opts[1], members.map((m) => m.id), os.userInfo().username)
            if (granted) catalog.setWorkspaceRegistry(opts[1], granted.repo.id, granted.path)
            console.log(`workspace ${opts[1]}: ${catalog.workspace(opts[1]).members.length} repositories${members.length ? ` (added ${members.map((m) => m.name).join(', ')})` : ''}${granted ? `; ${granted.repo.name} lists its callers in ${granted.path}, read from its snapshot once "proofmesh index ${granted.repo.name}" captures it` : ''}`)
            return 0
          }
          if (opts[0] === 'remove' && opts[1]) {
            const ids = opts.slice(2).map((r) => catalog.repository(r).id)
            const n = catalog.removeFromWorkspace(opts[1], ids)
            console.log(ids.length ? `${n} repositories removed from workspace ${opts[1]}` : n ? `workspace ${opts[1]} removed` : `no workspace named ${opts[1]}`)
            return 0
          }
          if (opts[0] === 'link' && opts[1]) return runWorkspaceLink(catalog, dataDir, opts[1])
          if (opts[0] === 'list') {
            const all = catalog.workspaces()
            if (!all.length) console.log('no workspaces; create one with: proofmesh workspace add <name> <repository>...')
            for (const w of all) {
              const registries = catalog.workspaceRegistries(w.name)
              console.log(`${w.name}  ${w.members.map((id) => `${catalog.repository(id).name}${registries.has(id) ? ` (registry ${registries.get(id)})` : ''}`).sort().join(', ')}  by ${w.created_by} at ${w.created_at}`)
            }
            return 0
          }
          throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh workspace add <name> <repository>... [--registry <repository>:<path>] | workspace link <name> | workspace list | workspace remove <name> [<repository>...]')
        } finally {
          catalog.close()
        }
      }
      case 'check': {
        const catalog = Catalog.open(dataDir)
        try { return runBoundaryCheck(catalog, rest) } finally { catalog.close() }
      }
      case 'repo': {
        if (rest[0] === 'boundaries') {
          const catalog = Catalog.open(dataDir)
          try { return registerBoundaries(catalog, rest.slice(1)) } finally { catalog.close() }
        }
        if (rest[0] === 'conventions') {
          const catalog = Catalog.open(dataDir)
          try { return runConventions(catalog, rest.slice(1)) } finally { catalog.close() }
        }
        if (rest[0] === 'clients') {
          const catalog = Catalog.open(dataDir)
          try { return runClients(catalog, rest.slice(1)) } finally { catalog.close() }
        }
        if (rest[0] === 'list') {
          const catalog = Catalog.open(dataDir)
          try {
            for (const r of catalog.repositories()) {
              console.log(`${r.id}  ${r.name}  ${r.root}${catalog.activeTrust(r.id) ? '  trusted: build evaluation' : ''}`)
              for (const w of rootWarnings(r.root, r.name)) process.stderr.write(`warning: ${r.id} ${w}\n`)
            }
            return 0
          } finally {
            catalog.close()
          }
        }
        if ((rest[0] === 'trust' || rest[0] === 'untrust') && rest[1]) {
          const catalog = Catalog.open(dataDir)
          try {
            const repo = catalog.repository(rest[1])
            if (rest[0] === 'untrust') {
              const n = catalog.revokeTrust(repo.id)
              console.log(n ? `build evaluation trust revoked for ${repo.name}; the next index runs without executing build logic` : `${repo.name} had no trust grant`)
              return 0
            }
            if (!rest.includes('--build-evaluation')) throw new ProofmeshError('INVALID_ARGUMENT', 'name what you trust: proofmesh repo trust <repository> --build-evaluation')
            const grant = catalog.grantTrust(repo.id, os.userInfo().username)
            console.log(`build evaluation trusted for ${repo.name} by ${grant.granted_by} at ${grant.granted_at}`)
            console.log('Indexing may now run this repository\'s build logic (MSBuild evaluation, analyzers, source generators) with your permissions. Revoke with: proofmesh repo untrust ' + repo.id)
            return 0
          } finally {
            catalog.close()
          }
        }
        if (rest[0] === 'config' && rest[1]) {
          const opts = rest.slice(2)
          // --include and --exclude repeat, one glob each; --clear removes the stored scope (#886).
          const all = (flag: string) => { const out: string[] = []; for (let v = take(opts, flag); v !== undefined; v = take(opts, flag)) out.push(v); return out }
          const include = all('--include'), exclude = all('--exclude'), clear = has(opts, '--clear')
          if (include.length || exclude.length || clear) {
            if (opts.length || (clear && (include.length || exclude.length))) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh repo config <repository> [--include <glob>]... [--exclude <glob>]... | --clear')
            const scope = clear ? NO_SCOPE : normalizeScope({ include, exclude }, 'repo config')
            const catalog = Catalog.open(dataDir)
            try {
              const repo = catalog.resolveRepository(rest[1])
              catalog.setScope(repo.id, scope)
              console.log(clear ? `scope of ${repo.name} cleared; the next index reads every path again (or the scope in .proofmesh/config, if the tree has one)` : `scope of ${repo.name}: ${[scope.include.length ? `include ${scope.include.join(', ')}` : '', scope.exclude.length ? `exclude ${scope.exclude.join(', ')}` : ''].filter(Boolean).join('; ')}; the next index rebuilds with it`)
              return 0
            } finally {
              catalog.close()
            }
          }
          const adapter = take(opts, '--adapter'), memory = take(opts, '--memory-mb')
          if (!adapter || !memory || !/^[1-9]\d*$/.test(memory)) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh repo config <repository> --adapter <id> --memory-mb <whole number of MB> | [--include <glob>]... [--exclude <glob>]... | --clear')
          const catalog = Catalog.open(dataDir)
          try {
            const repo = catalog.resolveRepository(rest[1])
            const { extensions: _installed, ...stored } = catalog.adapterConfig(repo.id, adapter)
            catalog.setAdapterConfig(repo.id, adapter, { ...stored, adapter_memory_mb: Number(memory) })
            console.log(`adapter ${adapter} may use ${memory} MB of resident memory when indexing ${repo.name}; the next index applies it`)
            return 0
          } finally {
            catalog.close()
          }
        }
        if (rest[0] === 'move' && rest[1] && rest[2]) {
          const catalog = Catalog.open(dataDir)
          try {
            const repo = catalog.repository(rest[1]), to = path.resolve(rest[2])
            if (!fs.existsSync(to) || !fs.statSync(to).isDirectory()) throw new ProofmeshError('INVALID_ARGUMENT', `${to} is not a directory`)
            const snap = catalog.currentSnapshot(repo.id)
            let commit: string | undefined
            if (snap) { const db = openSnapshot(catalog, snap); try { commit = JSON.parse((db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}').commit } finally { db.close() } }
            if (!sameRepository(repo.root, to, commit)) throw new ProofmeshError('INVALID_ARGUMENT', `${to} is not the top of a working tree of the same git repository as ${repo.root}${commit ? `, nor of one holding commit ${commit} of its current snapshot` : ''}; register it with proofmesh repo add instead`)
            // Trust is a person's grant to run one checkout's build logic, and anyone may move a registration, so trust never moves with it.
            const revoked = catalog.revokeTrust(repo.id)
            const moved = catalog.moveRepository(repo.id, to)
            console.log(`${moved.name} (${moved.id}) moved from ${repo.root} to ${moved.root}; its snapshots, notes and observations stay. Index it to capture this working tree.`)
            if (revoked) console.log(`Build evaluation trust was revoked by the move; a person grants it again for the new checkout with: proofmesh repo trust ${moved.id} --build-evaluation`)
            return 0
          } finally {
            catalog.close()
          }
        }
        if (rest[0] !== 'add' || !rest[1]) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh repo add <path> [--name N] | repo list | repo config <repository> --adapter <id> --memory-mb <n> | repo move <repository> <new-path> | repo trust <repository> --build-evaluation | repo untrust <repository>')
        const opts = rest.slice(2)
        const name = take(opts, '--name')
        const catalog = Catalog.open(dataDir)
        try {
          const repo = catalog.addRepository(rest[1], name)
          console.log(repo.id)
          for (const w of rootWarnings(repo.root, repo.name)) process.stderr.write(`warning: ${w}\n`)
        } finally {
          catalog.close()
        }
        return 0
      }
      case 'index': {
        const opts = [...rest]
        const jobFlag = take(opts, '--job'), rev = take(opts, '--rev'), keepCurrent = has(opts, '--keep-current'), noWait = has(opts, '--no-wait'), allowPartial = has(opts, '--allow-partial'), timings = has(opts, '--timings')
        // The adapters that can are kept warm for the next index, which then parses only what changed (#625); the host inherits the variable.
        if (has(opts, '--warm')) process.env.PROOFMESH_WARM = '1'
        if (!opts[0]) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh index <repository-id or path> [--rev <commit-ish> [--keep-current]] [--no-wait] [--allow-partial] [--timings] [--warm]')
        const jobs = Catalog.open(dataDir)
        let jobId: string
        // Every index is a job row, so status and get_job see it; one the MCP server spawned names its row with --job.
        try { jobId = jobFlag ?? jobs.createJob(jobs.repository(opts[0]).id, os.userInfo().username) } catch (e) { jobs.close(); throw e }
        // The host holds every relationship until the write, so it runs under the machine rule's heap; a host that dies of heap exhaustion fails its job by name.
        if (needsHeap()) {
          jobs.close()
          // The index host and its adapters are processes that each load megabytes of JavaScript: V8 keeps what it compiled in the user's cache directory, not the data directory, so the next start is sooner (#625, #848).
          if (!process.env.NODE_COMPILE_CACHE) { const cache = compileCacheDir(VERSION); if (cache) process.env.NODE_COMPILE_CACHE = cache }
          // A host that died of heap exhaustion or a signal, or exited before it recorded its outcome, left its row open; this process says how it ended (FR840).
          const failOpenJob = (error: string) => {
            const again = Catalog.open(dataDir)
            try {
              const state = again.job(jobId)?.state
              if (state !== 'succeeded' && state !== 'failed') again.updateJob(jobId, { state: 'failed', finished_at: new Date().toISOString(), error })
            } finally { again.close() }
          }
          const host = await runUnderHeap([...argv, ...(jobFlag ? [] : ['--job', jobId])]).catch((e) => { failOpenJob(storedMessage(e)); throw e })
          if (host.died) failOpenJob(`the index host ${host.died} before it recorded the job's outcome`)
          return host.code
        }
        stopWithOuterProcess()
        // Progress goes to stderr, so stdout stays the parseable summary.
        // The same figures go to the job row, at the same cadence, so get_job shows what stderr shows (FR274).
        const recordAdapters = () => {
          if (!started) return
          // Adapters run one after another, so the live ones are the one analysing now; progress_at moves on every tick, in any phase.
          const live = report.current()
          jobs.updateJob(jobId, { progress_at: new Date().toISOString(), adapter_progress: JSON.stringify(live ? { [live.adapter]: live } : {}) })
        }
        const report = progressReporter((line) => process.stderr.write(`${line}\n`), testMs('PROOFMESH_TEST_PROGRESS_INTERVAL_MS', 50, 60000), recordAdapters)
        const stages = stageTimer()
        let started = false, phase = '', beat = 0
        const plan: Record<string, { mode: string; analyse: number; reuse: number }> = {}
        // A finished job keeps counts that mean something: the files indexed, not the last phase's zero.
        const succeed = (r: Awaited<ReturnType<typeof indexRepository>>) => jobs.updateJob(jobId, { state: 'succeeded', finished_at: new Date().toISOString(), phase: 'done', done: r.counts.indexed, total: r.counts.indexed, progress_at: new Date().toISOString(), result: JSON.stringify({ snapshot_id: r.snapshotId, status: r.status, counts: r.counts, reuse: r.reuse ?? null, ...(r.built_whole ? { built_whole: r.built_whole } : {}), commit: r.commit ?? null, ...(r.memoryRestarts ? { memory_restarts: r.memoryRestarts } : {}), ...(r.fallbacks ? { fallbacks: r.fallbacks } : {}), ...(r.partial ? { partial: r.partial } : {}), memory: { host_heap_mb: heapLimitMb(), adapter_budgets: r.adapterBudgets } }) })
        // The run report names the adapter that failed and those that had finished, so a failed index says where it broke.
        const fail = (e: unknown) => {
          const failure = asProofmeshError(e)
          const { failed_adapter: failedAdapter, completed_adapters: completedAdapters } = failure.details
          jobs.updateJob(jobId, { state: 'failed', finished_at: new Date().toISOString(), error: storedMessage(failure), ...(failedAdapter ? { result: JSON.stringify({ failed_adapter: failedAdapter, completed_adapters: completedAdapters ?? [] }) } : {}) })
        }
        let settled = false
        const firstIndex = jobs.publishedSnapshots(jobs.repository(opts[0]).id).length === 0
        let r: Awaited<ReturnType<typeof indexRepository>>
        try {
          // --keep-current: a commit indexed for impact_completeness leaves the repository's current snapshot as it was (FR109).
          r = await indexRepository(dataDir, opts[0], (p) => {
            const now = new Date().toISOString(), label = phaseLabel(p)
            if (p.plan && p.adapter) plan[p.adapter] = p.plan
            // Running from the first progress, which comes after the lease is held, so status never sees it running without one.
            report.update(p)
            stages.update(p)
            // One write per progress, the running adapter's figures with the phase: each is a commit of the catalog (#625).
            const live = report.current()
            jobs.updateJob(jobId, {
              ...(started ? {} : { state: 'running', started_at: now, owner: LEASE_OWNER }), phase: label, done: p.done, total: p.total, progress_at: now,
              ...(label !== phase ? { phase_started_at: now } : {}), ...(p.plan ? { plan: JSON.stringify(plan) } : {}),
              adapter_progress: JSON.stringify(live ? { [live.adapter]: live } : {}),
            })
            started = true
            phase = label
          }, undefined, rev, keepCurrent && !!rev, {
            wait: !noWait, allowPartial, onNotice: (line) => process.stderr.write(`${line}\n`),
            // The job row is final before the index lease is free, so get_job never reads a finished job as interrupted (FR740).
            onSettled: (o) => { if ('result' in o) succeed(o.result); else fail(o.error); settled = true },
            // A job waiting behind another index is alive: refresh its heartbeat so no poller reads it as interrupted and starts another.
            onWait: () => { const at = Date.now(); if (at - beat >= 10_000) { beat = at; jobs.updateJob(jobId, { progress_at: new Date(at).toISOString() }) } },
          })
        } catch (e) {
          report.stop()
          if (!settled) fail(e)
          const { batches_kept: kept, batches_total: keptOf } = asProofmeshError(e).details
          if (kept !== undefined) process.stderr.write(`${kept} of ${keptOf} batches were kept; index again to resume, or with --allow-partial to publish what was analysed\n`)
          jobs.close()
          throw e
        }
        const phases = report.stop()
        const repoId = jobs.repository(opts[0]).id, trusted = !!jobs.activeTrust(repoId)
        jobs.close()
        for (const f of r.fallbacks ?? []) console.log(`adapter ${f.adapter} could not analyse ${f.files} file${f.files === 1 ? '' : 's'}, so the syntax tier read them: ${f.reason}`)
        if (r.partial) console.log(`partial snapshot: adapter ${r.partial.adapters.join(', ')} failed, ${r.partial.missing} of ${r.partial.files} files are missing; they are failed with adapter_died, and indexing again asks the adapter again`)
        if (r.resumed) console.log(`resumed from checkpoint: ${r.resumed.done} of ${r.resumed.total} batches were already done`)
        // repo move and repo untrust drop the grant without an index, so the index that runs without it says so (FR1720).
        if (r.analysisMode === 'no_execution' && r.adapterBudgets.csharp && !trusted) console.log(`analysed without build evaluation: C# projects were read without running MSBuild, so C# resolution may be partial; a person grants it with: proofmesh repo trust ${repoId} --build-evaluation`)
        if (r.built_whole) console.log(`snapshot built whole: ${r.built_whole}`)
        if (r.reuse?.reused) console.log(`reused the facts of ${r.reuse.reused} of ${r.reuse.reused + r.reuse.analysed} files whose inputs did not change`)
        console.log(`snapshot ${r.snapshotId} ${r.status}${r.commit ? ` from commit ${r.commit} (${rev}); the working tree was not read` : ''}${r.analysisMode === 'trusted_build' ? ' (analysed with build execution)' : ''}`)
        // The Observatory's Galaxy and Terrain layout are caches of the sealed snapshot: `serve` lays them out as it starts and the first view builds them otherwise, so a cold index no longer spends half a second of its time on them (#624; before #851 a patched index already left them to the first view).
        const staged = stages.stop()
        console.log(`discovered ${r.counts.discovered}, indexed ${r.counts.indexed}, excluded ${r.counts.excluded_by_rule}, unsupported ${r.counts.unsupported}, failed ${r.counts.failed}`)
        if (r.counts.failed) for (const f of ((runTool(dataDir, 'workspace_status', { repository_id: repoId, ...STATUS_LIMITS }).data.failed_files ?? []) as Array<{ path: string; reason: string }>).slice(0, 20)) console.log(`failed ${f.path}: ${f.reason}`)
        console.log(`index host heap ${heapLimitMb()} MB`)
        if (firstIndex) offerDeps(dataDir, repoId)
        const budgets = Object.entries(r.adapterBudgets)
        if (budgets.length) console.log(`adapter memory budget ${budgets.map(([id, b]) => `${id} ${b.mb} MB (${b.source === 'setting' ? 'set' : 'half of this machine\'s memory, 8 to 32 GB'})`).join(', ')}`)
        if (timings) {
          console.log(`timings in milliseconds\n${staged.map((s) => `  ${s.stage} ${s.ms}`).join('\n')}\n  total ${staged.reduce((n, s) => n + s.ms, 0)}`)
          // Inside the initialize and analyze stages above: what an adapter timed of its own work, where it reports any.
          for (const [id, own] of Object.entries(r.adapterPhaseMs)) console.log(`adapter ${id} phases in milliseconds, within the stages above\n${Object.entries(own).map(([name, ms]) => `  ${name} ${ms}`).join('\n')}`)
        }
        console.log(`phases ${phases.map((p) => `${p.phase} ${duration(p.ms)}`).join(', ')} (job ${jobId})`)
        // A load the engine or the system stopped for memory can have a sampled peak under the budget: that peak is not what the load needed (#751).
        const over = (m: { peak_rss_mb: number | null; budget_mb: number }) => m.peak_rss_mb !== null && m.peak_rss_mb > m.budget_mb
        for (const m of r.memoryRestarts ?? []) console.log(m.at_load
          ? `adapter ${m.adapter} ${over(m) ? `needed ${m.peak_rss_mb} MB to load the project, over its memory budget of ${m.budget_mb} MB` : `ran out of memory loading the project under its memory budget of ${m.budget_mb} MB (highest sampled peak ${m.peak_rss_mb ?? 'unknown'} MB)`}: its ${m.files} file${m.files === 1 ? '' : 's'} failed with memory_budget, with no restart, since a smaller batch cannot shrink the load. Raise the budget: proofmesh repo config <repository> --adapter ${m.adapter} --memory-mb <MB above ${over(m) ? m.peak_rss_mb : m.budget_mb}>`
          : `adapter ${m.adapter} passed its memory budget of ${m.budget_mb} MB (peak ${m.peak_rss_mb ?? 'unknown'} MB) on ${m.files} file${m.files === 1 ? '' : 's'}: ${m.action === 'smaller_batches' ? 'restarted with smaller batches' : m.action === 'file_failed' ? 'file failed with memory_budget' : 'its files failed with memory_budget'}`)
        // Seconds per analysed file, per adapter: the figure that says how long a repository of a given size will take (FR276).
        const perFile = Object.entries(plan).flatMap(([id, p]) => { const ms = phases.find((x) => x.phase === `analyze ${id}`)?.ms; return ms !== undefined && p.analyse > 0 ? [`${id} ${(ms / 1000 / p.analyse).toFixed(2)}`] : [] })
        if (perFile.length) console.log(`adapter seconds per file ${perFile.join(', ')}`)
        const peaks = Object.entries(r.adapterPeakRssKb)
        if (peaks.length) console.log(`adapter peak memory ${peaks.map(([id, kb]) => `${id} ${kb >= 1048576 ? `${(kb / 1048576).toFixed(1)} GiB` : `${Math.round(kb / 1024)} MiB`}`).join(', ')}`)
        const settling = Date.now()
        await settleCompactions()
        // The wait is after the totals above, so it is its own line (#1244).
        if (timings) console.log(`  seal: compaction (after publish) ${Date.now() - settling}`)
        return 0
      }
      case 'watch': {
        const opts = [...rest]
        const interval = Number(take(opts, '--interval') ?? 300), quiet = Number(take(opts, '--quiet-ms') ?? 1500)
        const poll = has(opts, '--poll')
        if (!opts[0] || !(interval > 0) || !(quiet >= 0)) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh watch <repository> [--interval SECONDS] [--quiet-ms MS] [--poll]')
        const stop = new AbortController()
        for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => stop.abort())
        await watch(dataDir, opts[0], { intervalMs: interval * 1000, quietMs: quiet, poll, signal: stop.signal, log: (line) => console.log(line) })
        return 0
      }
      case 'status': {
        const opts = [...rest]
        const json = has(opts, '--json')
        if (has(opts, '--fresh')) {
          // Compares the working tree with the current snapshot and starts nothing: what the plugin's hooks ask before indexing.
          const catalog = Catalog.open(dataDir)
          try {
            const sessionHead = has(opts, '--session-head')
            const repo = catalog.resolveRepository(opts[0])
            const snapshot = catalog.currentSnapshot(repo.id)
            const head = sessionHead ? spawnSync('git', ['-C', repo.root, 'rev-parse', '--verify', 'HEAD^{commit}'], gitOptions()).stdout?.trim() || null : undefined
            if (!snapshot) {
              const error = noSnapshot(catalog, repo.id)
              if (sessionHead) error.details.head_commit = head
              throw error
            }
            const db = openSnapshot(catalog, snapshot)
            const t = (() => { try { return treeFreshness(db, dataDir, repo.root, repo.id) } finally { db.close() } })()
            const failed = lastIndexFailure(catalog, repo.id)
            const out = { repository_id: repo.id, name: repo.name, snapshot_id: snapshot.id, view_port: activeViewPort(dataDir), ...(head === undefined ? {} : { head_commit: head || null }), current: t.current, changed_count: t.changed.length, changed: t.changed.slice(0, 20), trail_recording: catalog.trailRecording(repo.id), failed_job: failed && { id: failed.job.id, state: failed.job.state, finished_at: failed.job.finished_at, error: failed.job.error } }
            if (json) console.log(JSON.stringify(out, null, 2))
            else console.log(`${t.current ? `${repo.name}: snapshot ${snapshot.id} matches the working tree` : `${repo.name}: the working tree differs from snapshot ${snapshot.id}: ${t.changed.length} files changed${t.changed.length ? `, such as ${t.changed.slice(0, 3).map((c) => `${c.path} (${c.change})`).join(', ')}` : ''}`}${failed ? `; ${failed.note}` : ''}`)
            return 0
          } finally {
            catalog.close()
          }
        }
        // A path names a repository as well as its id does.
        const named = opts[0] ? (() => { const c = Catalog.open(dataDir); try { return c.repository(opts[0]!).id } finally { c.close() } })() : undefined
        const env = runTool(dataDir, 'workspace_status', { ...(named ? { repository_id: named } : {}), ...STATUS_LIMITS })
        if (json) console.log(JSON.stringify(env, null, 2))
        else {
          for (const j of (env.data.jobs as IndexJob[] | undefined) ?? []) console.log(`index job ${j.id} ${j.state}${j.started_at ? ` since ${j.started_at}` : `, requested ${j.requested_at}`} by ${j.requested_by}${j.phase ? `: ${j.phase}${countLabel(j.done, j.total)}` : ''}`)
          const failed = (() => { const c = Catalog.open(dataDir); try { return lastIndexFailure(c, (env.data.repository as { id: string }).id) } finally { c.close() } })()
          if (failed) console.log(failed.note)
          // Which adapters this install can run now, and why the others cannot (FR387).
          const specs = registryFor(dataDir, named).specs, down = specs.filter((s) => !s.entry())
          console.log(`adapters available: ${specs.filter((s) => !down.includes(s)).map((s) => s.id).join(', ')}${down.length ? `; unavailable: ${down.map((s) => `${s.id} (${s.missing?.() ?? s.unavailable()})`).join(', ')}` : ''}`)
          const d = env.coverage!.dispositions
          for (const f of ((env.data.failed_files ?? []) as Array<{ path: string; reason: string }>).slice(0, 20)) console.log(`failed ${f.path}: ${f.reason}`)
          console.log(`snapshot ${env.snapshot!.id} (${env.snapshot!.analysis_mode})${env.snapshot!.commit ? ` of commit ${env.snapshot!.commit} (${env.snapshot!.ref})` : ''}, published ${env.snapshot!.published_at}`)
          console.log(`files ${env.coverage!.files_discovered}: indexed ${d.indexed}, excluded ${d.excluded_by_rule}, unsupported ${d.unsupported}, failed ${d.failed}, pending ${d.pending}`)
          console.log(`capabilities ${Object.entries(env.coverage!.capabilities).map(([k, v]) => `${k}=${v}`).join(' ')}`)
          // The language census (FR141): one line per row, in the tool's order, with the capability each row is weakest in.
          const census = (env.data.languages ?? []) as CensusRow[]
          if (env.completion.truncated) console.log(`answer cut to fit max_bytes ${MAX_LIMITS.max_bytes}: the longest lists are shortened, languages last`)
          console.log(`languages ${census.length}${census.length ? '' : ' (this snapshot predates the census; index again)'}`)
          for (const r of census) { const w = weakestCapability(r); console.log(`  ${r.language}${r.extension ? ` ${r.extension}` : ''}: ${r.files} file${r.files === 1 ? '' : 's'}, tier ${r.tier}, weakest ${w.capability}=${w.level}${r.remedy ? `, remedy: ${r.remedy}` : ''}`) }
          const redacted = env.data.redacted_secrets as { files: number; by_rule: Record<string, number> } | undefined
          if (redacted) console.log(`redacted credentials in ${redacted.files} file${redacted.files === 1 ? '' : 's'}: ${Object.entries(redacted.by_rule).map(([k, v]) => `${k} ${v}`).join(', ')}`)
          console.log(`unresolved ${env.unresolved.count}${Object.keys(env.unresolved.by_reason).length ? ` (${Object.entries(env.unresolved.by_reason).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`)
          // The rules discovery applied, and what each adapter read from outside the repository (FR004).
          const catalog = Catalog.open(dataDir)
          try {
            const db = openSnapshot(catalog, catalog.snapshot(env.snapshot!.id)!)
            const meta = Object.fromEntries((db.prepare("select key, value from meta where key in ('analysis_config', 'adapters')").all() as Array<{ key: string; value: string }>).map((m) => [m.key, JSON.parse(m.value)]))
            db.close()
            console.log(meta.analysis_config ? `analysis ${Object.entries(meta.analysis_config as Record<string, unknown>).map(([k, v]) => `${k} ${v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : [v].flat().join(' ')}`).join('; ')}` : 'analysis configuration not recorded in this snapshot; index again to record it')
            for (const a of meta.adapters as Array<{ id: string; version: string; analysis_mode: string; external_inputs: string[] }>) {
              const missing = a.external_inputs.filter((i) => i.endsWith(' missing')).length
              console.log(`adapter ${a.id} ${a.version} ${a.analysis_mode}: ${a.external_inputs.length - missing} external inputs read, ${missing} missing`)
            }
          } finally {
            catalog.close()
          }
        }
        return 0
      }
      case 'mcp': {
        // A person looking up the flags must not start a server that waits on stdin (#152).
        if (rest.includes('--help') || rest.includes('-h')) { console.log(`usage: proofmesh ${MCP_USAGE}`); return 0 }
        const opts = [...rest], profiles = toolProfiles(take(opts, '--tools'))
        Catalog.open(dataDir).close()
        const editing = has(opts, '--editor')
        if (editing && profiles.includes('evidence')) throw new ProofmeshError('INVALID_ARGUMENT', '--editor requires a graph tool profile such as core')
        if (opts.includes('--http')) {
          const s = await serveHttp(dataDir, VERSION, Number(take(opts, '--port') ?? 7318), profiles, editing ? {} : undefined)
          if (editing) for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void s.close().then(() => process.exit(0)) })
          console.log(`MCP over Streamable HTTP: ${s.url}`)
          console.log(`Authorization: Bearer ${s.token}`)
          return await new Promise<number>(() => {})
        }
        await serveStdio(dataDir, VERSION, profiles, editing)
        // A client stops a stdio server by closing stdin, a clean exit; the SDK's transport does not watch for it (#147).
        return await new Promise<number>((resolve, reject) => process.stdin.once('end', () => resolve(0)).once('error', reject))
      }
      case 'view': {
        const opts = [...rest]
        const port = Number(take(opts, '--port') ?? 7317)
        const noOpen = has(opts, '--no-open')
        Catalog.open(dataDir).close()
        const server = await startViewServer(dataDir, port)
        const forgetPort = announceViewPort(dataDir, server.port)
        process.once('exit', forgetPort)
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
          forgetPort()
          void server.close().then(() => process.exit(0))
        })
        console.log(`Observatory: ${server.launchUrl}`)
        setTimeout(() => { try { void terrainPayload(dataDir, galaxyFor(dataDir).gz).catch(() => {}) } catch { /* built on first request instead */ } }, 0)
        if (!noOpen) spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [server.launchUrl], { stdio: 'ignore', detached: true }).unref()
        return await new Promise<number>(() => {})
      }
      case 'debug': {
        if (rest[0] !== 'dump' || rest[1] !== '--normalized' || !rest[2]) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh debug dump --normalized <snapshot-id>')
        const catalog = Catalog.open(dataDir)
        try {
          const snap = catalog.snapshot(rest[2])
          if (!snap) throw new ProofmeshError('NOT_FOUND', `snapshot ${rest[2]} is not in the catalog`)
          const db = openSnapshot(catalog, snap)
          try { await pipeline(Readable.from(normalizedDumpChunks(db)), process.stdout, { end: false }) } finally { db.close() }
        } finally {
          catalog.close()
        }
        return 0
      }
      case 'export': return await runGraphExport(dataDir, rest, VERSION)
      case 'bundle': return runBundle(dataDir, rest, take, has)
      case 'backup': {
        if (!rest[0]) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh backup <dir>')
        const r = await backup(dataDir, path.resolve(rest[0]))
        console.log(`backup of ${dataDir} written to ${path.resolve(rest[0])}: ${r.files} files, hashed in backup-manifest.json`)
        return 0
      }
      case 'restore': {
        const opts = [...rest], into = take(opts, '--into')
        if (!opts[0] || !into) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh restore <dir> --into <data-dir>')
        const r = restore(path.resolve(opts[0]), path.resolve(into))
        console.log(`restored ${r.files} files into ${path.resolve(into)}; every hash matched the backup manifest`)
        return 0
      }
      case 'gc': return runGc(dataDir, rest, take, has)
      case 'trail': return await runTrail(dataDir, rest, take)
      case 'snapshot': {
        if (rest[0] === 'export' && rest[1]) {
          const opts = [...rest], out = take(opts, '--out'), id = take(opts, '--snapshot'), includeSource = has(opts, '--include-source'), writer = take(opts, '--writer')
          if (!out) throw new ProofmeshError('INVALID_ARGUMENT', SNAPSHOT_USAGE)
          const m = exportSnapshot(dataDir, opts[1]!, id, path.resolve(out), writer, includeSource)
          console.log(`snapshot ${m.snapshot.id} of commit ${m.commit} written to ${path.resolve(out)}: ${Object.keys(m.files).length} file hashes, ${m.store.bytes} bytes of sealed facts, ${includeSource ? 'source included' : 'no source'}`)
          console.log(`on a clone at that commit: proofmesh snapshot import <repository> ${path.resolve(out)}`)
          return 0
        }
        if (rest[0] === 'import' && rest[1] && rest[2]) {
          const started = Date.now()
          const r = await importSnapshot(dataDir, rest[1], path.resolve(rest[2]), os.userInfo().username)
          console.log(`snapshot ${r.snapshotId} imported from ${r.origin.writer} (repository ${r.origin.repository_name}, exported ${r.origin.exported_at}), commit ${r.commit}, in ${((Date.now() - started) / 1000).toFixed(1)} s`)
          console.log(r.stale.length ? `${r.stale.length} of ${r.files} files differ from the working tree and are stale: ${r.stale.slice(0, 10).join(', ')}${r.stale.length > 10 ? ', ...' : ''}; proofmesh index replaces the snapshot with one built here` : `all ${r.files} files match the working tree`)
          return 0
        }
        if ((rest[0] !== 'pin' && rest[0] !== 'unpin') || !rest[1]) throw new ProofmeshError('INVALID_ARGUMENT', SNAPSHOT_USAGE)
        const catalog = Catalog.open(dataDir)
        try { catalog.pin(rest[1], rest[0] === 'pin') } finally { catalog.close() }
        console.log(`snapshot ${rest[1]} ${rest[0] === 'pin' ? 'pinned: retention keeps it until you unpin it' : 'unpinned'}`)
        return 0
      }
      case 'mcp-config': return runMcpConfig(dataDirFlag, rest, take)
      case '--version':
      case '-v':
        console.log(versionLine(VERSION))
        return 0
      case 'version':
        console.log(versionText(VERSION))
        return 0
      case undefined:
      case 'help':
      case '--help':
        console.log(USAGE)
        return 0
      default:
        throw new ProofmeshError('INVALID_ARGUMENT', `unknown command ${cmd}\n${USAGE}`)
    }
  } catch (e) {
    const err = asProofmeshError(e)
    process.stderr.write(`proofmesh: ${err.code}: ${err.message}\n`)
    // Asked for JSON, the refusal comes as JSON too, with its details (FR872).
    if (argv.includes('--json')) console.log(JSON.stringify(err.toJSON(), null, 2))
    return cmd === 'check' || (cmd === 'repo' && rest[0] === 'boundaries') ? 2 : 1
  }
}

// `node dist/cli.mjs …` runs the CLI; bin/proofmesh.mjs imports main instead.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2))

/** What may go wrong with a registered root: it lives where the system deletes files, it is gone, or its name hides which directory it is. */
export function rootWarnings(root: string, name: string): string[] {
  const temporary = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].flatMap((t) => { try { return [t, fs.realpathSync(t)] } catch { return [t] } })
  return [
    ...(temporary.some((t) => root === t || root.startsWith(`${t}${path.sep}`)) ? [`root ${root} is under a temporary directory and may disappear; register a stable checkout, or move the registration with proofmesh repo move`] : []),
    ...(!fs.existsSync(root) ? [`root ${root} no longer exists; proofmesh repo move points the registration at the checkout's new place`] : []),
    ...(path.basename(root) !== name ? [`name ${name} differs from its directory ${path.basename(root)}`] : []),
  ]
}


/** The whole file of a published snapshot, rebuilt from its deltas when it is kept as one; for tools that read a snapshot directly. */
export function openSnapshotFile(dataDir: string, snapshotId: string): string {
  const catalog = Catalog.open(dataDir)
  try { return snapshotFile(catalog, catalog.snapshot(snapshotId)!) } finally { catalog.close() }
}
