import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { sha256File } from '../core/hash.js'
import { Catalog, type InstalledAdapter, type ScipIndexRecord } from '../meshstore/catalog.js'
import type { Discovered } from './discovery.js'
import { NO_SCOPE, type Scope } from './scope.js'

export type AdapterSpec = {
  id: string
  languages: Set<string>
  /** Source files this adapter analyses: lower-case extension, with its dot, to the language it is. */
  extensions: Record<string, string>
  /** Configuration files this adapter needs captured, by file name. */
  isConfig: (name: string) => boolean
  /** Build manifests this adapter analyses as sources whatever their extension: the language of a file name (with its path and first bytes), or undefined. Other adapters still read them as configuration. */
  manifest?: (name: string, rel?: string, head?: string) => string | undefined
  /** Files per `analyze` request when the adapter analyses several at once (PROOFMESH_ANALYZE_CHUNK still wins); the default is 20. */
  chunk?: number
  /** Resolves the adapter entry point, or undefined when it is not installed or no longer the file a person installed. */
  entry: () => string | undefined
  /** Why entry() is undefined, as a file disposition detail. */
  unavailable: () => string
  /** For an adapter a person builds: what is missing and where entry() looked, said beside unavailable() in the index's answer and in status (FR385). */
  missing?: () => string
  /** For an adapter a person installed: the hash its entry file had then, which joins snapshot identity. */
  sha256?: string
  /** The syntax tier reads this adapter's files when it is unavailable, fails on a file, or dies (FR311, FR313). */
  fallback?: boolean
  /** The adapter can serve indexes from a warm process (`--serve <socket>`, warm.ts). */
  warm?: boolean
  /** Settings the core passes at initialize, beside the repository's own configuration for the adapter. */
  config?: () => Record<string, unknown>
}

const here = path.dirname(fileURLToPath(import.meta.url))

/** Where the C# adapter is looked for: only the override when one is set, so one naming a file that is not there leaves the adapter unavailable and the census says so (FR138). */
function csharpCandidates(): string[] {
  if (process.env.PROOFMESH_CS_ADAPTER) return [process.env.PROOFMESH_CS_ADAPTER]
  return [
    path.join(here, 'adapters', 'csharp', 'Proofmesh.Adapter.CSharp.dll'),
    path.resolve(here, '..', '..', '..', '..', 'adapters', 'csharp', 'bin', 'Release', 'net10.0', 'Proofmesh.Adapter.CSharp.dll'),
    path.resolve(here, '..', '..', '..', 'adapters', 'csharp', 'bin', 'Release', 'net10.0', 'Proofmesh.Adapter.CSharp.dll'),
  ]
}
const csharpAdapterPath = (): string | undefined => csharpCandidates().find((c) => fs.existsSync(c))

/** The names an API description goes by (FR253), read by the build adapter for the endpoints it declares: `openapi.yaml`, `swagger.json`, `orders.openapi.yaml`. */
/** A module-federation config in JSON, read by the build adapter for its shared entries (FR10760 to FR10769). */
const FEDERATION_NAME = /^(module-)?federation(\.[\w-]+)*\.json$/i
/** Spring Boot's auto-configuration lists, read by the build adapter for the classes they name (#1093). */
const SPRING_LIST = /(^|\/)META-INF\/(spring\/[^/]+\.AutoConfiguration\.imports|spring\.factories)$/
const OPENAPI_NAME = /^((openapi|swagger)([.\-_].+)?|.+[.\-_](openapi|swagger))\.(ya?ml|json)$/i

/** Schema-first contracts (FR400, FR401), read by the build adapter for what they declare: their symbols are declarations, not configuration. */
export const CONTRACT_NAME = /\.(proto|graphql|gql)$/i

/**
 * Deploy files (FR2240 to FR2243), read by the build adapter's deploy.ts by the same rules: Dockerfiles, Compose files, GitLab CI and Makefiles by
 * name, GitHub Actions workflows by path, and Kubernetes manifests by a top-level apiVersion and kind in their first bytes.
 */
const DEPLOY_NAME = /^(Dockerfile(\..+)?|.+\.dockerfile|compose\.ya?ml|docker-compose.*\.ya?ml|\.gitlab-ci\.yml|Makefile)$/
export const isDeployFile = (name: string, rel = name, head = '') => DEPLOY_NAME.test(name) || /^\.github\/workflows\/[^/]+\.ya?ml$/.test(rel) || (/\.ya?ml$/.test(name) && /^apiVersion:/m.test(head) && /^kind:/m.test(head))

/**
 * The HTML files a source may name as an Angular `templateUrl` (#938): every quoted `.html` path in a file that says `templateUrl`, resolved against the file.
 * More than the real ones is sound (an extra file only re-analyses more); only the files named here are part of a TypeScript fact's cache key.
 */
export const isHtml = (file: string) => /\.html?$/i.test(file)
export const templateUrls = (rel: string, bytes: Buffer): string[] =>
  bytes.includes('templateUrl') ? [...bytes.toString('utf8').matchAll(/['"`]([^'"`\n]+\.html?)['"`]/gi)].map((m) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]!))) : []

const SYNTAX: Record<string, string> = {
  '.ipynb': 'jupyter',
  '.java': 'java', '.go': 'go', '.rs': 'rust', '.rb': 'ruby', '.lua': 'lua', '.zig': 'zig', '.dart': 'dart', '.ex': 'elixir', '.exs': 'elixir', '.php': 'php',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp', '.hxx': 'cpp',
  '.sh': 'bash', '.bash': 'bash', '.scala': 'scala', '.sc': 'scala', '.kt': 'kotlin', '.kts': 'kotlin',
  '.swift': 'swift', '.sql': 'sql', '.prisma': 'prisma',
}
const TS = { '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.vue': 'vue', '.svelte': 'svelte', '.astro': 'astro' }

/** Where a package's entry file is, looked up once: the index asks for each adapter's entry many times (#625). A package that cannot be resolved throws every time, as before. */
const found = new Map<string, string>()
const resolved = (name: string): string => found.get(name) ?? found.set(name, createRequire(import.meta.url).resolve(name)).get(name)!

export const BUILT_IN: AdapterSpec[] = [
  {
    // Vue and Svelte components are TypeScript or JavaScript in a container: their script blocks join the project (FR2280).
    id: 'typescript', languages: new Set(['typescript', 'javascript', 'vue', 'svelte', 'astro']), extensions: TS, fallback: true, warm: true,
    // Prisma schemas name the tables Prisma Client code queries (A36); the syntax tier still analyses them as sources.
    // An Angular component's `templateUrl` names any HTML file (`app.html` as much as `app.component.html`), so every HTML file is captured with the adapter's configuration (#882).
    isConfig: (name) => /^(tsconfig|jsconfig)(\..+)?\.json$/.test(name) || name === 'package.json' || /\.prisma$/i.test(name) || isHtml(name),
    entry: () => process.env.PROOFMESH_TS_ADAPTER ?? resolved('@proofmesh/adapter-typescript'),
    unavailable: () => 'adapter_unavailable:typescript',
  },
  {
    // 100 files a request: the adapter binds a request's files on every core, so 20 left most of them idle (#627).
    // Razor components and views are read as the C# they hold (#881): their own language, so the syntax tier never reads one with the C# grammar.
    id: 'csharp', chunk: 100, languages: new Set(['csharp', 'razor']), extensions: { '.cs': 'csharp', '.razor': 'razor', '.cshtml': 'razor' }, fallback: true, warm: true,
    isConfig: (name) => /\.(csproj|props|targets|sln|slnx)$/i.test(name) || ['global.json', 'nuget.config'].includes(name.toLowerCase()),
    entry: csharpAdapterPath,
    config: () => ({ unit_fingerprints: true }),
    unavailable: () => 'adapter_unavailable:csharp',
    missing: () => `not built: looked in ${csharpCandidates().join(', ')}`,
  },
  // Python: declarations from Tree-sitter, call targets from Pyright, which never runs Python.
  {
    id: 'python', chunk: 100, languages: new Set(['python']), extensions: { '.py': 'python', '.pyi': 'python' },
    isConfig: () => false,
    entry: () => resolved('@proofmesh/adapter-syntax/python'),
    unavailable: () => 'adapter_unavailable:python',
    // The adapter's environment is an allowlist without these variables, so the core reads them and passes them at initialize (FR670).
    // PROOFMESH_PYRIGHT_SERVERS caps how many Pyright servers share a large repository (FR7800); PROOFMESH_PYRIGHT_CONCURRENCY sets how many run at once and changes nothing.
    // PROOFMESH_PYRIGHT=off: no Pyright, so no resolved calls, in bounded time; the adapter's toolchain says so, so no snapshot or cached fact of the other mode is reused.
    config: () => ({ pyright_unannotated: process.env.PROOFMESH_PYRIGHT_UNANNOTATED === 'off' ? 'off' : 'on', ...(process.env.PROOFMESH_PYRIGHT === 'off' ? { pyright: 'off' } : {}), ...(process.env.PROOFMESH_PYRIGHT_SERVERS ? { pyright_servers: process.env.PROOFMESH_PYRIGHT_SERVERS } : {}), ...(process.env.PROOFMESH_PYRIGHT_CONCURRENCY ? { pyright_concurrency: process.env.PROOFMESH_PYRIGHT_CONCURRENCY } : {}) }),
  },
  // Terraform (A8, A25): static HCL, never terraform init.
  {
    id: 'terraform', languages: new Set(['terraform']), extensions: { '.tf': 'terraform' },
    isConfig: () => false,
    entry: () => resolved('@proofmesh/adapter-syntax/terraform'),
    unavailable: () => 'adapter_unavailable:terraform',
  },
  // The build graph (FR124 to FR129, FR151 to FR160, FR240 to FR249), schema-first contracts (FR400, FR401) and deploy files (FR2240 to FR2243): each manifest is a source for this adapter and, where another adapter reads it as configuration, for that one too.
  {
    id: 'build', languages: new Set(['build', 'deploy']), extensions: {},
    manifest: (name, rel, head) => (/^(go\.(mod|work)|package\.json|pnpm-workspace\.yaml|tsconfig(\..+)?\.json|pom\.xml|(settings|build)\.gradle(\.kts)?|libs\.versions\.toml|Cargo\.toml|pyproject\.toml|composer\.json|.+\.gemspec|BUILD|BUILD\.bazel|BUCK)$/.test(name) || FEDERATION_NAME.test(name) || SPRING_LIST.test(rel ?? name) || OPENAPI_NAME.test(name) || CONTRACT_NAME.test(name) ? 'build' : isDeployFile(name, rel, head) ? 'deploy' : undefined),
    isConfig: () => false,
    entry: () => resolved('@proofmesh/adapter-syntax/build'),
    unavailable: () => 'adapter_unavailable:build',
  },
  // The Tree-sitter syntax tier (A6, A23) comes after the semantic adapters, so it takes only the languages they do not cover; a file whose
  // adapter has `fallback` reaches it by the coordinator's handoff, never by its extension (FR311).
  {
    // Objective-C has no extension of its own: a .h or .m reaches it when its content says so.
    id: 'syntax', languages: new Set([...Object.values(SYNTAX), 'objc']), extensions: SYNTAX,
    isConfig: () => false,
    entry: () => resolved('@proofmesh/adapter-syntax'),
    unavailable: () => 'adapter_unavailable:syntax',
  },
]

function scipAdapterPath(): string | undefined {
  return [path.join(here, 'scip-adapter.mjs'), path.resolve(here, '..', '..', 'dist', 'scip-adapter.mjs')].find((c) => fs.existsSync(c))
}

/** A SCIP index as discovery sees it: whether the index file still has the hash it had when a person named it. */
/** `revoked` is the id of the revoked grant an index Proofmesh produced was run under: such an index is not read (A38). */
type ScipCoverage = ScipIndexRecord & { current: boolean; revoked?: string }

function scipSpec(indexes: ScipCoverage[]): AdapterSpec {
  return {
    id: 'scip', languages: new Set(), extensions: {}, isConfig: () => false, entry: scipAdapterPath, unavailable: () => 'adapter_unavailable:scip',
    config: () => ({ indexes: indexes.filter((i) => i.current).map((i) => ({ name: i.name, path: i.path, sha256: i.sha256, ...(i.run ? { run: i.run } : {}) })) }),
  }
}

/** An adapter a person installed runs only while its entry file is the one they installed (D13, US18). */
function installedSpec(a: InstalledAdapter): AdapterSpec {
  const state = () => (!fs.existsSync(a.entry) ? 'missing' : sha256File(a.entry) === a.sha256 ? 'ok' : 'changed')
  return {
    id: a.id, languages: new Set(Object.values(a.extensions)), extensions: a.extensions, sha256: a.sha256,
    isConfig: (name) => a.configNames.includes(name),
    entry: () => (state() === 'ok' ? a.entry : undefined),
    unavailable: () => (state() === 'changed' ? `adapter_changed:${a.id}` : `adapter_unavailable:${a.id}`),
  }
}

/** Which adapter analyses which file. Built-in adapters come first, so an installed one never takes their files. */
export class Registry {
  /** serviceRegistries: files a workspace names as a repository's service registry, captured so links read them from the snapshot (A7). */
  constructor(readonly specs: AdapterSpec[], readonly scip: ScipCoverage[] = [], readonly serviceRegistries: string[] = [], /** The scope a person stored for the repository (#886); empty when none, then the tree's .proofmesh/config applies. */ readonly scope: Scope = NO_SCOPE) {}
  /**
   * A27: a file a SCIP index covers goes to the SCIP adapter when no semantic adapter analyses it and it still has the content the
   * index was named against; a covered file that changed since, or whose index changed, stays with its usual adapter and says so.
   */
  route(d: Discovered, root: string): Discovered {
    let unusable: Discovered | undefined
    for (const ix of this.scip) {
      const covered = ix.files[d.path]
      if (!covered) continue
      const owner = d.role === 'source' && d.language ? this.specs.find((s) => s.languages.has(d.language!)) : undefined
      if (owner && owner.id !== 'syntax') return d
      if (d.status !== 'capture' && !(d.status === 'unsupported' && d.detail?.startsWith('no_adapter:'))) return d
      if (ix.current && sha256File(path.join(root, d.path)) === covered.hash) return { ...d, status: 'capture', detail: null, role: 'source', language: d.language ?? covered.language, adapter: 'scip', scip: ix.name }
      // A stale or revoked index does not stop the search: a later index may be valid. The first that is not is what is reported if none is.
      unusable ??= { ...d, detail: ix.revoked ? `scip_revoked:${ix.name}:${ix.revoked}` : `scip_stale:${ix.name}` }
    }
    return unusable ?? d
  }
  sourceLanguage(fileName: string): string | undefined {
    const ext = path.posix.extname(fileName).toLowerCase()
    for (const s of this.specs) if (Object.hasOwn(s.extensions, ext)) return s.extensions[ext]
    return undefined
  }
  manifestLanguage(fileName: string, rel?: string, head?: string): string | undefined {
    for (const s of this.specs) { const l = s.manifest?.(fileName, rel, head); if (l) return l }
    return undefined
  }
  configOwner(fileName: string): AdapterSpec | undefined {
    return this.specs.find((a) => a.isConfig(fileName))
  }
  owner(extension: string): AdapterSpec | undefined {
    return this.specs.find((s) => Object.hasOwn(s.extensions, extension.toLowerCase()))
  }
}

export const BUILT_IN_REGISTRY = new Registry(BUILT_IN)

/**
 * The built-in adapters and those installed in a data directory, and for a repository the SCIP indexes named for it. Index, strict
 * freshness and the watcher all classify through it.
 */
export function registryFor(dataDir: string, repositoryId?: string): Registry {
  const catalog = Catalog.open(dataDir)
  try {
    const revokedGrant = (i: ScipIndexRecord) => (i.run && (!catalog.trustGrant(i.run.grant_id) || catalog.trustGrant(i.run.grant_id)!.revoked_at) ? i.run.grant_id : undefined)
    const scip = repositoryId ? catalog.scipIndexes(repositoryId).map((i) => { const revoked = revokedGrant(i); return { ...i, current: !revoked && fs.existsSync(i.path) && sha256File(i.path) === i.sha256, ...(revoked ? { revoked } : {}) } }) : []
    return new Registry([...BUILT_IN, ...catalog.installedAdapters().map(installedSpec), ...(scip.length ? [scipSpec(scip)] : [])], scip, repositoryId ? catalog.registryPaths(repositoryId) : [], repositoryId ? catalog.scope(repositoryId) : undefined)
  } finally {
    catalog.close()
  }
}
