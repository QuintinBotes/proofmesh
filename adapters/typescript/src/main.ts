// Proofmesh TypeScript adapter: reads only the captured workspace and the TypeScript library declarations; never runs repository code.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import type * as TS from 'typescript'
import { graphqlDocument } from '../../syntax/src/contracts.js'
import { declaredFacts, type ClientRule } from './declared-clients.js'
import { readAngularTemplate } from '../../syntax/src/angular.js'
import { isFramework, readSfc, templateUses, virtualText, type Framework, type Sfc, type TemplateScope } from '../../syntax/src/sfc.js'

const ts = createRequire(import.meta.url)('typescript') as typeof TS
const VERSION = '0.2.68'
const INITIALIZE_PROGRESS_MS = 30_000
type Range = { start_byte: number; end_byte: number; start_line: number; end_line: number }
type Declaration = { signature: string; doc?: string }
type External = { module: string; name: string; declarations?: Declaration[]; declaration_count?: number }
type Ref = { symbol: string } | { file: string } | { external: External }

let workspace = ''
/** The repository itself, read only for installed packages under node_modules: external inputs (A2), never sources. */
let repoRoot = ''
let capturedOnly = false
/** The in-house HTTP and messaging wrappers the repository declares (#622). */
let clientRules: ClientRule[] = []
let externalInputs: string[] = []
let files: Array<{ path: string; language: string }> = []
/** A warm process, kept between indexes (see serveAt). */
const serving = process.argv[2] === '--serve'
/**
 * One program per set of project configurations with equal options; `program` and `checker` are those of the project whose file is being
 * read. A cold index that releases each program once read (#1303) keeps how to make it again (`again`).
 */
type Project = { program: TS.Program; checker: TS.TypeChecker; host: TS.CompilerHost; byName: boolean; again?: { roots: string[]; options: TS.CompilerOptions } }
const projects: Project[] = []
const projectOf = new Map<string, Project>()
let program: TS.Program | undefined
let checker: TS.TypeChecker
let current: Project | undefined
const use = (p: Project) => { program = p.program; checker = p.checker; current = p }
/** Declarations by file and position, not node identity, so a call from one project finds a declaration another project read. */
const declLocal = new Map<string, string>()
// Ordinals are local to the target symbol and survive line shifts in a replayed caller.
type NavigationDeclaration = { key: string; range: Range; kind: string; name: string; symbol?: string }
const navigationByFile = new Map<string, NavigationDeclaration[]>()
const navigationKeys = new Map<string, string>()
const overloadOrdinals = new Map<string, number>()
const overloadedSymbols = new Set<string>()
// Import bindings use declaration identities so edits in another file can move their targets.
const declarationKeys = new Map<string, string>()
const constructorOf = new Map<string, string>()
/** Pulumi resources by the `new` expression that constructs each (A8, A25). */
const resourceLocal = new Map<string, string>()
/** TypeORM and Prisma tables already declared, each by the smallest path that maps or accesses it, at its first site there (A9, A36; #687). */
const declaredTables = new Set<string>()
/** Each Prisma model's table by its Prisma Client accessor, read from the workspace's Prisma schemas (A36). */
const prismaTables = new Map<string, { qualified: string; name: string }>()
/** Candidate Express registrations and decorated classes in path order, read once every file is indexed; then the route facts by file. */
const routeSites: Array<TS.CallExpression | TS.ClassDeclaration> = []
const routeFacts = new Map<string, Array<Record<string, unknown>>>()
/** GraphQL resolver maps' root objects, `Query: { ... }` and the like, in path order (FR402). */
const resolverRoots: TS.PropertyAssignment[] = []
const keyOf = (n: TS.Node) => `${n.getSourceFile().fileName}|${n.pos}|${n.end}|${n.kind}`
const symbolsByFile = new Map<string, Array<Record<string, unknown>>>()
/** Per file, where the nodes are whose facts or symbols a pass over every file reads (resources, routes, resolver maps, Prisma accesses). */
const globalSites = new Map<string, number[]>()
/** The digest of every program file's outline, which every file's facts may depend on; see cutsOf(). */
let outlineDigest = ''
/** Each analysed file's own unit key, when the files it imports are known; see buildProjects. */
const unitKeys = new Map<string, string>()
/**
 * A local id names no position, so an edit inside a body that moves later declarations leaves other files' facts as they were (#31).
 * Two ids named alike are told apart by the order they are made in, which only an outline change moves.
 */
const named = new Map<string, number>()
const unique = (id: string, counts = named) => {
  const n = (counts.get(id) ?? 0) + 1
  counts.set(id, n)
  return n === 1 ? id : `${id}~${n}`
}
/**
 * Names that may denote a repository class, interface, enum, type alias, variable, function or method: their own, and the names default
 * imports and renaming imports or exports give; only an identifier with one of these names can reference one, and the checker decides whether it does.
 */
const refNames = new Set<string>()
/** Local function IDs distinguish direct recursion from a fallback to an enclosing declaration. */
const localFunctions = new Set<string>()
/** Symbol kinds a use can reference. */
const REFERABLE = /^(class|interface|enum|type_alias|variable|function|method|property|field)$/
/** Per file, the UTF-8 offset of each UTF-16 position; for a file of ASCII text, whose offsets are its positions, only its byte order mark (#32). */
const byteMaps = new Map<TS.SourceFile, Int32Array | number>()
/** Vue and Svelte components by absolute path, with their text as stored (FR2280); empty in a repository without one, which then reads as before. */
const sfcs = new Map<string, Sfc & { framework: Framework; text: string; unread?: string }>()
/** The `class` symbol of each component, which owns its scripts' top-level code (FR2281). */
const components = new Set<string>()
const SCRIPT_KINDS: Record<string, TS.ScriptKind> = { '': ts.ScriptKind.JS, js: ts.ScriptKind.JS, javascript: ts.ScriptKind.JS, jsx: ts.ScriptKind.JSX, ts: ts.ScriptKind.TS, typescript: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX }

/** Memoised: it is asked for every declaration and call, and path.relative cost a quarter of a second an index (#31); the workspace is set once. */
const relOf = new Map<string, string>()
const rel = (abs: string) => relOf.get(abs) ?? relOf.set(abs, path.relative(workspace, abs).split(path.sep).join('/')).get(abs)!
const inWorkspace = (abs: string) => !rel(abs).startsWith('..') && !path.isAbsolute(rel(abs)) && !rel(abs).split('/').includes('node_modules')
/** The package a file under node_modules belongs to, such as `greeter` or `@fx/util`. */
const packageOf = (file: string): string | undefined => {
  const parts = file.split(/[\\/]/), i = parts.lastIndexOf('node_modules')
  if (i < 0 || !parts[i + 1]) return undefined
  return parts[i + 1]!.startsWith('@') ? `${parts[i + 1]}/${parts[i + 2]}` : parts[i + 1]
}
/** A workspace path under node_modules, read from the repository's own node_modules instead: packages are never captured. */
const installedPath = (abs: string): string | undefined => {
  // Most reads are of sources: a path naming no node_modules is never under one (#687).
  if (!repoRoot || !abs.includes('node_modules')) return undefined
  const r = path.relative(workspace, abs)
  return repoRoot && !r.startsWith('..') && !path.isAbsolute(r) && r.split(path.sep).includes('node_modules') ? path.join(repoRoot, r) : undefined
}
/** Workspace member name to its directory in the workspace, from the manifests as they stand: what an install would link into node_modules (#712). */
let members = new Map<string, string>()
const globRegex = (g: string) => new RegExp(`^${g.replace(/^\.\//, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '(?:.*/)?')}$`)
function findMembers(): void {
  members = new Map()
  const manifests = files.filter((f) => path.posix.basename(f.path) === 'package.json').map((f) => f.path)
  for (const root of manifests) {
    const dir = path.posix.dirname(root)
    let globs: unknown = readJson(path.join(workspace, root))?.workspaces
    if (globs && !Array.isArray(globs)) globs = (globs as { packages?: unknown }).packages
    // pnpm lists its packages in pnpm-workspace.yaml: the `- glob` lines under `packages:`, read without a YAML parser.
    const yaml = ts.sys.readFile(path.join(workspace, dir, 'pnpm-workspace.yaml')) ?? (repoRoot ? ts.sys.readFile(path.join(repoRoot, dir, 'pnpm-workspace.yaml')) : undefined)
    if (yaml !== undefined) globs = [...(Array.isArray(globs) ? globs : []), ...(/^packages:\s*\n((?:[ \t]+-.*\n?|\s*#.*\n?)*)/m.exec(yaml)?.[1] ?? '').split('\n').map((l) => /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(l)?.[1]).filter((g): g is string => !!g)]
    if (!Array.isArray(globs)) continue
    const inc = globs.filter((g): g is string => typeof g === 'string' && !g.startsWith('!')).map(globRegex), exc = globs.filter((g): g is string => typeof g === 'string' && g.startsWith('!')).map((g) => globRegex(g.slice(1)))
    for (const m of manifests) {
      const mdir = path.posix.dirname(m), within = dir === '.' ? mdir : mdir.startsWith(`${dir}/`) ? mdir.slice(dir.length + 1) : undefined
      if (within === undefined || within === '.' || !inc.some((r) => r.test(within)) || exc.some((r) => r.test(within))) continue
      const name = readJson(path.join(workspace, m))?.name
      if (typeof name === 'string' && !members.has(name)) members.set(name, mdir)
    }
  }
}
/** The member directory's own file for a path through a member's name in some node_modules, which is where an install would put it. */
function memberPath(abs: string): string | undefined {
  if (!members.size || !abs.startsWith(workspace + path.sep)) return undefined
  const parts = abs.split(path.sep), i = parts.lastIndexOf('node_modules')
  if (i < 0 || !parts[i + 1]) return undefined
  const n = parts[i + 1]!.startsWith('@') ? 2 : 1, name = parts.slice(i + 1, i + 1 + n).join('/'), dir = members.get(name)
  // An install that reaches the importing file, at any directory above it, answers instead.
  const above = path.relative(workspace, parts.slice(0, i).join(path.sep)).split(path.sep).join('/') || '.'
  return dir === undefined || installed(above, name) ? undefined : path.join(workspace, dir, ...parts.slice(i + 1 + n))
}
/** Reads that fall back to the member's directory where no installed copy answers, so an installed package still wins; the node_modules folders above a member exist for the compiler's lookups. */
const withMembers = (r: ReturnType<typeof compilerReads>) => {
  const via = <T>(read: (p: string) => T, p: string): T | undefined => { const m = memberPath(p); return m === undefined ? undefined : read(m) }
  return {
    ...r,
    fileExists: (p: string) => r.fileExists(p) || via(r.fileExists, p) === true,
    readFile: (p: string) => r.readFile(p) ?? via(r.readFile, p),
    directoryExists: (p: string) => r.directoryExists(p) || via(r.directoryExists, p) === true || scopeFolder(p),
  }
}
const scopeFolder = (p: string) => members.size > 0 && p.startsWith(workspace + path.sep) && (path.basename(p) === 'node_modules' || (path.basename(path.dirname(p)) === 'node_modules' && [...members.keys()].some((n) => n.startsWith(`${path.basename(p)}/`))))
/** A package linked into node_modules from the repository itself, as npm workspaces link them, is read from the captured copy. */
function realpath(abs: string, viaMembers = true): string {
  const installed = installedPath(abs)
  if (!installed) return (viaMembers && memberPath(abs)) || abs
  let real: string
  try { real = fs.realpathSync(installed) } catch { return (viaMembers && memberPath(abs)) || abs }
  const r = path.relative(repoRoot, real)
  return !r.startsWith('..') && !path.isAbsolute(r) && !r.split(path.sep).includes('node_modules') ? path.join(workspace, r) : abs
}
const readsInstalled = {
  fileExists: (p: string) => ts.sys.fileExists(installedPath(p) ?? p),
  readFile: (p: string) => ts.sys.readFile(installedPath(p) ?? p),
  directoryExists: (p: string) => ts.sys.directoryExists(installedPath(p) ?? p),
  getDirectories: (p: string) => ts.sys.getDirectories(installedPath(p) ?? p),
}
// A session edit is reconstructed from sealed blobs. Config paths, triple-slash references and module resolution
// must all see the same files, even when a compiler option names a directory outside the project.
const libDir = path.dirname(ts.getDefaultLibFilePath({}))
function compilerReads() {
  if (!capturedOnly) return readsInstalled
  const allowed = (p: string) => {
    const absolute = path.resolve(p)
    return absolute === workspace || absolute.startsWith(workspace + path.sep) ||
      absolute === libDir || (path.dirname(absolute) === libDir && /^lib[\w.-]*\.d\.ts$/.test(path.basename(absolute)))
  }
  return {
    fileExists: (p: string) => allowed(p) && ts.sys.fileExists(p),
    readFile: (p: string) => allowed(p) ? ts.sys.readFile(p) : undefined,
    directoryExists: (p: string) => allowed(p) && ts.sys.directoryExists(p),
    getDirectories: (p: string) => allowed(p) ? ts.sys.getDirectories(p) : [],
    // buildProjects already supplies each project's complete list of captured roots.
    readDirectory: () => [],
  }
}
const noExt = (p: string) => p.replace(/\.[^./]+$/, '')

/** 3 when the file as stored starts with a UTF-8 byte order mark, which ts.sys.readFile drops from the text. */
function bomBytes(file: string): number {
  const head = Buffer.alloc(3)
  try { const fd = fs.openSync(installedPath(file) ?? file, 'r'); try { fs.readSync(fd, head, 0, 3, 0) } finally { fs.closeSync(fd) } } catch { return 0 }
  return head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0
}

/** UTF-8 byte offset in the file as stored for every UTF-16 position of the file's text. */
function bytesAt(sf: TS.SourceFile, pos: number): number {
  let map = byteMaps.get(sf)
  if (map === undefined) {
    const text = sfcs.get(sf.fileName)?.text ?? sf.text
    let b = bomBytes(sf.fileName)
    // A map is 4 bytes per character, kept for every file of the program: only text with a non-ASCII character needs one.
    if (!/[^\x00-\x7f]/.test(text)) { byteMaps.set(sf, b); return b + pos }
    map = new Int32Array(text.length + 1)
    for (let i = 0; i < text.length; i++) {
      map[i] = b
      const c = text.charCodeAt(i)
      if (c < 0x80) b += 1
      else if (c < 0x800) b += 2
      else if (c >= 0xd800 && c <= 0xdbff) { b += 4; map[++i] = b - 4 + 0 }
      else b += 3
    }
    map[text.length] = b
    byteMaps.set(sf, map)
  }
  return typeof map === 'number' ? map + pos : map[pos]!
}

function range(sf: TS.SourceFile, start: number, end: number): Range {
  return {
    start_byte: bytesAt(sf, start), end_byte: bytesAt(sf, end),
    start_line: sf.getLineAndCharacterOfPosition(start).line + 1, end_line: sf.getLineAndCharacterOfPosition(end).line + 1,
  }
}

const DEFAULT_OPTIONS: TS.CompilerOptions = { allowJs: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler }
/**
 * Each file is parsed and bound once and shared by every project whose options parse it alike, as an editor's document registry shares
 * them: a workspace member's sources are read by every project that imports it by name (#751).
 */
const sourceFiles = new Map<string, TS.SourceFile>()
/** The keys of sourceFiles this index has read (warm process only). */
const readNow = new Set<string>()
/** The programs' option groups of the last index in a warm process: when they change, no file it kept is read again. */
let lastGroups: string | undefined
const registry = ts.createDocumentRegistry()
const resolutionCaches = new Map<string, TS.ModuleResolutionCache>()
/** Options that name a project's own output or configuration file and do not change how a module resolves. */
const EMIT_ONLY = new Set(['configFilePath', 'outDir', 'rootDir', 'declarationDir', 'outFile', 'tsBuildInfoFile'])
const optionsKey = (options: TS.CompilerOptions) => JSON.stringify(options, (k, v) => (EMIT_ONLY.has(k) ? undefined : v))
/**
 * Options that only change how a module name resolves. A base configuration's `${configDir}` paths differ in every configuration that
 * extends it, so they do not split programs: each file resolves its imports with its own configuration's options instead (#751).
 */
const RESOLUTION_ONLY = new Set(['paths', 'pathsBasePath', 'baseUrl'])
const programKey = (options: TS.CompilerOptions) => JSON.stringify(options, (k, v) => (EMIT_ONLY.has(k) || RESOLUTION_ONLY.has(k) ? undefined : v))
/** The options of the configuration that owns each source, by absolute path, with their cache key: how that file's own imports resolve. */
const resolverOf = new Map<string, { options: TS.CompilerOptions; key: string }>()
/** How a file's imports resolve in a program, which reads workspace members by name or not: a cache never mixes the two. */
function resolverFor(file: string, fallback: TS.CompilerOptions, byName: boolean): { options: TS.CompilerOptions; cache: TS.ModuleResolutionCache } {
  const { options, key } = resolverOf.get(file) ?? { options: fallback, key: optionsKey(fallback) }, at = `${byName}${key}`
  const cache = resolutionCaches.get(at) ?? resolutionCaches.set(at, ts.createModuleResolutionCache(workspace, (f) => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase()), options)).get(at)!
  return { options, cache }
}
/** Files a TypeScript file's cache unit names declarations of one by one; past that its key is every outline the file reaches (#751). */
const MAX_CLOSURE = 1000
/** Member files beyond its own sources all programs may read, as a multiple of the workspace's sources, before a program reads no members (#751). */
const MEMBER_READS = 4
class MemberReadsExceeded extends Error {}

function createProject(rootNames: string[], options: TS.CompilerOptions, progress: () => void, byName = true, read?: (fileName: string) => void): Project {
  delete options.plugins
  // Options that make the compiler print to stdout would corrupt the adapter's JSON protocol (#481).
  for (const k of ['traceResolution', 'extendedDiagnostics', 'diagnostics', 'listFiles', 'listFilesOnly', 'listEmittedFiles', 'explainFiles', 'generateTrace', 'generateCpuProfile', 'pretty']) delete (options as Record<string, unknown>)[k]
  const host = ts.createCompilerHost(options)
  host.trace = undefined
  Object.assign(host, byName ? withMembers(compilerReads()) : compilerReads(), { realpath: (p: string) => realpath(p, byName) })
  const getSourceFile = host.getSourceFile.bind(host), settings = registry.getKeyForCompilationSettings(options)
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    progress()
    if (!reparsing) read?.(fileName)
    const parsed = `${typeof languageVersion === 'object' ? `${languageVersion.languageVersion}|${languageVersion.impliedNodeFormat}` : languageVersion}|${fileName.endsWith('.d.ts') ? '' : settings}`
    const key = `${fileName}|${parsed}`
    let sf = sourceFiles.get(key)
    // A warm process checks each file it kept against the text it reads now, once an index (#625): a changed or removed file is read again.
    if (sf && serving && !readNow.has(key) && host.readFile(fileName) !== sf.text) { sourceFiles.delete(key); sf = undefined }
    if (!sf) {
      sf = parseSource(fileName, languageVersion, parsed, host) ?? getSourceFile(fileName, languageVersion, onError, shouldCreate)
      if (sf) { sourceFiles.set(key, sf); parseKeys.set(sf, `${rel(fileName)}|${parsed}`) }
    }
    if (sf && serving) readNow.add(key)
    return sf
  }
  if (sfcs.size) {
    // A component is a root of its project whatever its extension; it parses as its scripts, and imports of it resolve to it.
    Object.assign(options, { allowNonTsExtensions: true })
    const getShared = host.getSourceFile
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
      if (!sfcs.has(fileName)) return getShared(fileName, languageVersion, onError, shouldCreate)
      progress()
      return componentSource(fileName, languageVersion)
    }
  }
  // Configurations whose options resolve alike share one resolution cache, so a member imported by name is looked up once, not once per
  // project; a file resolves as its own configuration would, which may be another of the program's (#751).
  host.resolveModuleNameLiterals = (literals, file, redirected, opts, sf) => {
    const own = resolverFor(file, opts, byName)
    return literals.map((l) => ({ resolvedModule: resolveModule(l.text, file, own.options, host, own.cache, redirected, ts.getModeForUsageLocation(sf, l, own.options)) }))
  }
  const p = ts.createProgram(rootNames, options, host)
  return { program: p, checker: seeded(p), host, byName, again: { roots: rootNames, options } }
}

/**
 * The program's checker, with every workspace class's and interface's types made in path and position order. The checker reduces a union of
 * structurally identical types, as `c ? MobilePart : Part`, to the one it made first, so an inferred signature named the class of whichever
 * file was read first (#1219).
 */
// shortcut: top-level declarations only; walk namespaces and nested classes too if their reductions show up in a warm-vs-cold diff.
function seeded(p: TS.Program): TS.TypeChecker {
  const c = p.getTypeChecker()
  for (const sf of p.getSourceFiles().filter((f) => inWorkspace(f.fileName)).sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0))) {
    for (const s of sf.statements) {
      const sym = (ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s)) && s.name ? c.getSymbolAtLocation(s.name) : undefined
      if (!sym) continue
      c.getDeclaredTypeOfSymbol(sym)
      if (ts.isClassDeclaration(s)) c.getTypeOfSymbol(sym)
    }
  }
  return c
}

/** A component as the checker reads it: its scripts at their own offsets, with the default export its compiler gives it when no script writes one (FR2280). */
function componentSource(fileName: string, languageVersion: TS.ScriptTarget | TS.CreateSourceFileOptions): TS.SourceFile {
  const sfc = sfcs.get(fileName)!, scripts = sfc.unread ? [] : sfc.scripts
  const text = virtualText(sfc.text, scripts)
  const exported = scripts.some((s) => /\bexport\s+default\b/.test(sfc.text.slice(s.start, s.end)))
  return ts.createSourceFile(fileName, exported ? text : `${text}\nexport default {}\n`, languageVersion, false, SCRIPT_KINDS[scripts.find((s) => s.lang)?.lang ?? ''])
}

/** Module resolution that also finds `.vue` and `.svelte` files, by relative path, alias or package, where TypeScript would find `<name>.vue.ts` (FR2282). */
function resolveModule(spec: string, file: string, options: TS.CompilerOptions, host: TS.ModuleResolutionHost, cache?: TS.ModuleResolutionCache, redirected?: TS.ResolvedProjectReference, mode?: TS.ResolutionMode): TS.ResolvedModuleFull | undefined {
  if (!sfcs.size) return ts.resolveModuleName(spec, file, options, host, cache, redirected, mode).resolvedModule
  const component = (f: string) => f.endsWith('.ts') && sfcs.has(f.slice(0, -3))
  const r = ts.resolveModuleName(spec, file, options, { ...host, fileExists: (f) => component(f) || host.fileExists(f) }, cache, redirected, mode).resolvedModule
  return r && component(r.resolvedFileName) ? { ...r, resolvedFileName: r.resolvedFileName.slice(0, -3), extension: ts.Extension.Ts } : r
}

/**
 * A project per tsconfig.json or jsconfig.json, with that configuration's options, extends and path aliases. Each source belongs to the
 * nearest configuration above it, as an editor would open it; sources under none share the default options.
 */
function buildProjects(): void {
  try { build(true) } catch (e) {
    if (!(e instanceof OnePerProgramUnsupported)) throw e
    // A pass this way of reading has no part for, found in a program's files: everything is read again, every program at once.
    const kept = share
    reset()
    sourceFiles.clear()
    share = kept
    build(false)
  }
}
class OnePerProgramUnsupported extends Error {}
function build(onePerProgram: boolean): void {
  // The compiler and cache-key passes are synchronous. Report at work checkpoints so a stalled pass can still time out.
  let lastProgress = performance.now()
  const progress = (message: string) => {
    const now = performance.now()
    if (now - lastProgress < INITIALIZE_PROGRESS_MS) return
    lastProgress = now
    send({ jsonrpc: '2.0', method: 'log', params: { level: 'info', message } })
  }
  const projectProgress = () => progress('Loading TypeScript projects')
  const declarationProgress = () => progress('Indexing TypeScript declarations')
  const outlineProgress = () => progress('Reading TypeScript outlines')
  // What each stage of the build cost, for `proofmesh index --timings`: a debug log line the host adds up by name.
  let lapAt = performance.now()
  const lap = (name: string) => { const now = performance.now(); send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `phase ${name} ${Math.round(now - lapAt)} ms` } }); lapAt = now }
  process.chdir(workspace)
  if (storeDir) outlineStore = readStore(OUTLINE_FILE)
  findMembers()
  const parseHost = { ...ts.sys, ...compilerReads() }
  const configs = files.map((f) => f.path).filter((p) => /^(tsconfig|jsconfig)\.json$/.test(path.posix.basename(p)))
  const dirOf = (c: string) => path.posix.dirname(c)
  const nearest = (p: string) => configs.filter((c) => dirOf(c) === '.' || p.startsWith(`${dirOf(c)}/`)).sort((a, b) => dirOf(b).length - dirOf(a).length || (a < b ? -1 : 1))[0] ?? ''
  for (const f of files) {
    progress('Preparing TypeScript projects')
    if (!isFramework(f.language)) continue
    const abs = path.join(workspace, f.path), text = ts.sys.readFile(abs) ?? '', sfc = readSfc(text, f.language)
    const lang = sfc.scripts.map((s) => s.lang ?? '').find((l) => !Object.hasOwn(SCRIPT_KINDS, l))
    sfcs.set(abs, { ...sfc, framework: f.language, text, unread: sfc.error ?? (lang === undefined ? undefined : `unsupported_script_lang:${lang}`) })
  }
  const owned = new Map<string, string[]>()
  for (const f of files) {
    progress('Preparing TypeScript projects')
    if (f.language === 'typescript' || f.language === 'javascript' || isFramework(f.language)) owned.set(nearest(f.path), [...(owned.get(nearest(f.path)) ?? []), f.path])
  }
  lap('read sources')
  // Configurations whose options check alike, with the same automatic types, share one program: a workspace member imported by name is
  // then read once, not once per package that reaches it (#751). The key leaves out the options naming each configuration's own files.
  const groups = new Map<string, { options: TS.CompilerOptions; rootNames: string[]; mine: string[] }>()
  for (const [config, mine] of [...owned].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    projectProgress()
    let options = { ...DEFAULT_OPTIONS }
    let rootNames = mine.map((p) => path.join(workspace, p))
    if (config) {
      const read = ts.readConfigFile(path.join(workspace, config), parseHost.readFile)
      const parsed = ts.parseJsonConfigFileContent(read.config ?? {}, parseHost, path.join(workspace, dirOf(config)))
      options = { ...parsed.options, allowJs: true, noEmit: true, skipLibCheck: true }
      rootNames = [...new Set([...parsed.fileNames, ...rootNames])]
    }
    const own = { options, key: optionsKey(options) }
    for (const p of mine) resolverOf.set(path.join(workspace, p), own)
    // shortcut: a script file of one package is global to every package of its group; split groups by such files if that misleads.
    const key = JSON.stringify([programKey(options), ts.getAutomaticTypeDirectiveNames(options, parseHost)])
    const group = groups.get(key)
    if (group) { group.rootNames.push(...rootNames); group.mine.push(...mine) } else groups.set(key, { options, rootNames, mine: [...mine] })
  }
  // Reading members by name may at most add MEMBER_READS times the workspace's sources to what the programs read, largest program first.
  // Past that a program is built without them: its imports of members stay unresolved, as before #712, and the load stays bounded (#751).
  let allowance = MEMBER_READS * files.length
  // A file is bound once and shared by programs as they are made (sourceFiles); a warm process shares it with a later index only while the
  // programs' options are the same, so a file is never bound under options a cold index would not first bind it with.
  const groupsNow = JSON.stringify([...groups.keys()])
  if (serving && groupsNow !== lastGroups) sourceFiles.clear()
  lastGroups = groupsNow
  const make = ({ options, rootNames, mine }: { options: TS.CompilerOptions; rootNames: string[]; mine: string[] }): Project => {
    let project: Project
    const roots = new Set(rootNames)
    let extra = 0
    const read = (f: string) => { if (!roots.has(f) && inWorkspace(f) && ++extra > allowance) throw new MemberReadsExceeded() }
    const create = () => {
      try { return createProject([...roots], options, projectProgress, true, read) } catch (e) { if (e instanceof MemberReadsExceeded) return createProject([...roots], options, projectProgress, false); throw e }
    }
    // One configuration the compiler cannot read degrades its own sources to the default options, not every project (#481).
    try { project = create() } catch { project = createProject(mine.map((p) => path.join(workspace, p)), { ...DEFAULT_OPTIONS }, projectProgress) }
    allowance = Math.max(0, allowance - extra)
    projects.push(project)
    for (const p of mine) projectOf.set(p, project)
    return project
  }
  const ordered = [...groups.values()].sort((a, b) => b.mine.length - a.mine.length)
  if (onePerProgram && ordered.length > 1 && onePerProgramReadable()) {
    readOnePerProgram(ordered, make, { lap, progress, projectProgress, declarationProgress, outlineProgress })
    return
  }
  for (const group of ordered) make(group)
  lap('create programs')
  externalInputs = packageInputs(() => progress('Reading TypeScript package inputs'), new Set(projects.flatMap((p) => p.program.getSourceFiles().filter((f) => !p.program.isSourceFileDefaultLibrary(f)).map((f) => f.fileName))))
  for (const f of files.filter((f) => /\.prisma$/i.test(f.path)).sort((a, b) => (a.path < b.path ? -1 : 1))) readPrismaSchema(fs.readFileSync(path.join(workspace, f.path), 'utf8'))
  lap('package inputs')
  // A program that holds Pulumi or Prisma types the `new` and client calls inside bodies, so its files read blank with any are parsed whole (Blanks).
  for (const project of projects) { use(project); if (siteBlanks.size && (has('pulumi') || has('prisma'))) parseWholly(project.program.getSourceFiles().map((f) => f.fileName).filter((f) => siteBlanks.has(f))) }
  const sourcesOf = () => [...projectOf].sort((a, b) => (a[0] < b[0] ? -1 : 1)).flatMap(([p, project]) => {
    const sf = project.program.getSourceFile(path.join(workspace, p))
    return sf ? [{ p, project, sf }] : []
  })
  let indexed = sourcesOf()
  for (const { p, project, sf } of indexed) { use(project); globalSites.set(p, syntacticSites(sf)) }
  const sites = () => [...globalSites.values()].reduce((n, s) => n + s.length, 0), before = sites()
  // With a store, what the checker can read for each file's declarations is worked out from the outlines first (declarationKey).
  const store = storeDir ? readStore() : share ? new Map<string, string>() : undefined
  unitCall = 0
  let units = store ? closureParts(lap, progress, outlineProgress) : undefined
  const shared = share && store && units ? shareDeclarations(indexed, store, units, declarationProgress, lap) : new Map<string, string>()
  const kept = new Map<string, string>()
  // Each file's entry, looked up first: a file read with blank bodies whose entry holds no writes is indexed now, which reads its bodies,
  // so it is parsed whole before any checker answers (Blanks).
  const entries = new Map<string, { key: string; raw?: string; entry?: StoreEntry }>()
  if (store && units) {
    for (const { p, project, sf } of indexed) {
      use(project)
      const key = declarationKey(p, sf.text, project, units), raw = store.get(key) ?? shared.get(key)
      entries.set(p, { key, raw, entry: raw === undefined ? undefined : parseEntry(p, raw) })
    }
    const whole = indexed.filter(({ p, sf }) => !entries.get(p)!.entry?.w && blankedFiles.get(sf.fileName) === sf).map(({ sf }) => sf.fileName)
    if (whole.length) { parseWholly(whole); indexed = sourcesOf() }
  }
  let worked = 0
  // In path order, not program order, so the file that declares a table or an endpoint several files name is the smallest path, whatever
  // programs the files fall in: the owner then depends on which files name it, not on the rest of the workspace (#687).
  for (const { p, project, sf } of indexed) {
    declarationProgress()
    use(project)
    if (!store || !units) { indexDeclarations(sf); continue }
    const { key, raw, entry } = entries.get(p)!
    try {
      // The file's part of the pass as it was: its writes replayed, its tables claimed now, as other files may have claimed them first.
      if (entry?.w) { replayWrites(sf, entry.w); claimTables(p, entry.o!, entry.t!); kept.set(key, raw!); continue }
      tape = { answers: entry?.a ?? [], at: 0, replay: !!entry }
      worked++
      let made: ReturnType<typeof indexDeclarations> | undefined
      const writes = recordWrites(sf, () => { made = indexDeclarations(sf) })
      if (tape.at !== tape.answers.length && tape.replay) throw new StoreMismatch('a stored declaration answer is left over')
      kept.set(key, storeEntry(p, tape.answers, writes, made!))
    } catch (e) {
      // Only a store changed outside the adapter disagrees with the file it was kept for: it is removed, so the next index reads none.
      if (e instanceof StoreMismatch && storeDir) fs.rmSync(path.join(storeDir, STORE_FILE), { force: true })
      throw e
    } finally { tape = undefined }
  }
  // How many files' part of the pass ran rather than replayed, for `--timings` readers and tests (#687).
  if (store && units) send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `declarations worked out ${worked} of ${indexed.length} files` } })
  lap('declarations')
  indexRoutes(declarationProgress)
  indexNextRoutes(declarationProgress)
  indexTanstackRoutes(declarationProgress)
  indexAngular(declarationProgress)
  indexResolvers(declarationProgress)
  indexVscode(declarationProgress)
  lap('routes and resolvers')
  // A route found makes its file's outline and scope read more, so the outlines are read again, now with every route site.
  // shortcut: every outline is read again when one file gains a route site; read only those files' outlines again if that costs too much.
  if (!units || sites() !== before) units = closureParts(lap, progress, outlineProgress)
  keepUnits(units, store, kept)
}

/** Each analysed file's unit key, and the stores as this index leaves them. */
function keepUnits(units: { global: string; parts?: Map<string, string> }, store: Map<string, string> | undefined, kept: Map<string, string>): void {
  unitKeys.clear()
  for (const [p, part] of units.parts ?? []) {
    use(projectOf.get(p)!)
    unitKeys.set(p, createHash('sha256').update(units.global).update(`${has('pulumi')}${has('prisma')}`).update(JSON.stringify(symbolsByFile.get(p) ?? [])).update(part).digest('hex'))
  }
  if (storeDir && store && (kept.size !== store.size || [...kept.keys()].some((k) => !store.has(k)))) writeStore(kept)
  if (storeDir && outlineStore && (outlinesKept.size !== outlineStore.size - 1 || [...outlinesKept.keys()].some((k) => !outlineStore!.has(k)))) {
    outlinesKept.set(VOCAB_KEY, JSON.stringify([...outlineVocab!.keys()]))
    writeStore(outlinesKept, OUTLINE_FILE)
  }
}

/**
 * Whether a cold index reads one program at a time (#1303): a first index, which analyses every file, of a workspace with no component
 * files and none of the passes that read across programs at once (GraphQL resolver maps, Angular, VS Code registrations), which each
 * program's files are also checked for as it is read (OnePerProgramUnsupported).
 */
function onePerProgramReadable(): boolean {
  if (serving || !storeDir || sfcs.size || [...(outlineStore ?? new Map()).keys()].some((k) => k !== VOCAB_KEY) || readStore().size) return false
  return !files.some((f) => {
    if (f.language !== 'typescript' && f.language !== 'javascript') return false
    const text = ts.sys.readFile(path.join(workspace, f.path)) ?? ''
    return GRAPHQL_KEY.test(text) || /@angular\/core|\b(?:registerSingleton|registerAction2|registerWorkbenchContribution2?)\b/.test(text)
  })
}

const LIB_DIR = path.dirname(ts.getDefaultLibFilePath({}))
/** Lets a program go once read: its files leave sourceFiles but those `keep` names (by default the library files every program reads). */
function release(project: Project, keep?: Set<string>): void {
  for (const [key, sf] of sourceFiles) if (!(keep ? keep.has(key) : path.dirname(sf.fileName) === LIB_DIR)) sourceFiles.delete(key)
  Object.assign(project, { program: undefined, checker: undefined })
  program = current = undefined
  checker = undefined as unknown as TS.TypeChecker
  byteMaps.clear()
}

/**
 * A cold first index of several programs, one program at a time (#1303): each program is made, read and released before the next, so the
 * adapter holds one program, not all. Every pass reads what it read with all programs at once and in the same order: the first round makes
 * each program in turn to declare its files and read its route sites; tables are then claimed in path order. The second makes each again to
 * name the route handlers it calls, read its Next.js and TanStack routes and its outlines, and analyse its files, whose facts wait for the
 * host; the endpoints are then declared in path order, as the passes over every file declare them, and the cache units are worked out.
 */
function readOnePerProgram(ordered: Array<{ options: TS.CompilerOptions; rootNames: string[]; mine: string[] }>, make: (group: { options: TS.CompilerOptions; rootNames: string[]; mine: string[] }) => Project, steps: { lap: (name: string) => void; progress: (message: string) => void; projectProgress: () => void; declarationProgress: () => void; outlineProgress: () => void }): void {
  // A helper would hold every program again to analyse a share of the files: it is left out, and this process analyses them all.
  if (share && share.part > 0) throw new Error('a TypeScript helper does not load for an index that reads one program at a time')
  const { lap, progress, projectProgress, declarationProgress, outlineProgress } = steps
  const log = (message: string) => send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message } })
  const paths = new Map([...projectOf.keys(), ...ordered.flatMap((g) => g.mine)].sort().map((p, i) => [p, i]))
  const byPath = <T extends { file: string }>(a: T, b: T) => paths.get(a.file)! - paths.get(b.file)!
  for (const f of files.filter((f) => /\.prisma$/i.test(f.path)).sort((a, b) => (a.path < b.path ? -1 : 1))) readPrismaSchema(fs.readFileSync(path.join(workspace, f.path), 'utf8'))
  const read = new Set<string>(), keys = new Map<Project, Set<string>>(), made = new Map<string, { out: Array<Record<string, unknown>>; tables: number[] }>()
  const entries = new Map<string, string>(), texts = new Map<string, string>()
  const ownedBy = (project: Project, group: { mine: string[] }) => [...group.mine].sort().flatMap((p) => {
    const sf = project.program.getSourceFile(path.join(workspace, p))
    return sf ? [{ p, sf }] : []
  })
  claimsLater = routesLater = true
  try {
    ordered.forEach((group, i) => {
      const project = make(group)
      use(project)
      lap('create programs')
      const program = project.program
      for (const sf of program.getSourceFiles()) if (!program.isSourceFileDefaultLibrary(sf)) read.add(sf.fileName)
      keys.set(project, new Set([...sourceFiles].filter(([, sf]) => program.getSourceFile(sf.fileName) === sf).map(([k]) => k)))
      viewsOf.set(project, new Map(program.getSourceFiles().filter((sf) => inWorkspace(sf.fileName)).map((sf) => [sf.fileName, parseKeys.get(sf) ?? sf.fileName])))
      programDigest(project)
      has('pulumi')
      const owned = ownedBy(project, group)
      for (const { p, sf } of owned) globalSites.set(p, syntacticSites(sf))
      for (const { p, sf } of owned) {
        declarationProgress()
        texts.set(p, sf.text)
        tape = { answers: [], at: 0, replay: false }
        try {
          let out: ReturnType<typeof indexDeclarations> | undefined
          const writes = recordWrites(sf, () => { out = indexDeclarations(sf) })
          made.set(p, out!)
          entries.set(p, storeEntry(p, tape.answers, writes, out!))
        } finally { tape = undefined }
      }
      lap('declarations')
      readRoutes(declarationProgress)
      if (resolverRoots.length || routeSites.some((n) => (ts.isCallExpression(n) && vscodeCallee(n)) || ngDecl(n))) throw new OnePerProgramUnsupported()
      routeSites.length = 0
      lap('routes and resolvers')
      release(project)
      log(`program ${i + 1} of ${ordered.length} released after declarations`)
    })
  } finally { claimsLater = routesLater = false }
  for (const [p, { out, tables }] of [...made].sort((a, b) => paths.get(a[0])! - paths.get(b[0])!)) claimTables(p, out, tables)
  log(`declarations worked out ${made.size} of ${made.size} files`)
  routesRead.routes.sort(byPath)
  routesRead.mounts.sort(byPath)
  externalInputs = packageInputs(() => progress('Reading TypeScript package inputs'), read)
  lap('package inputs')
  const outlines = outlineReader(), next: Array<[string, Array<() => void>]> = [], tanstack: Array<[string, Array<() => void>]> = []
  ordered.forEach((group, i) => {
    const project = projects[i]!
    Object.assign(project, createProject(project.again!.roots, project.again!.options, projectProgress, project.byName))
    use(project)
    lap('create programs again')
    for (const r of routesRead.routes) {
      if (typeof r.handler === 'string' || projectOf.get(r.file) !== project) continue
      r.handler = namedHandler(nodeAt(project.program.getSourceFile(path.join(workspace, r.file))!, ...r.handler.at) as TS.CallExpression)
    }
    try {
      declaredLater = next
      indexNextRoutes(declarationProgress, project)
      declaredLater = tanstack
      indexTanstackRoutes(declarationProgress, project)
    } finally { declaredLater = undefined }
    lap('routes and resolvers')
    readOutlines(outlines, project, i, outlineProgress)
    lap('outlines')
    for (const { p } of ownedBy(project, group)) analysed.set(p, analyzeFile(p))
    // Files a program the analysis reads but owns none of fail as not_in_program, as when every program is held.
    for (const p of group.mine) if (!analysed.has(p)) analysed.set(p, analyzeFile(p))
    lap('analyze')
    release(project, keys.get(projects[i + 1]!))
    log(`program ${i + 1} of ${ordered.length} released after analysis`)
  })
  declareRoutes(declarationProgress)
  for (const queue of [next, tanstack]) for (const [, writes] of queue.sort((a, b) => paths.get(a[0])! - paths.get(b[0])!)) for (const w of writes) w()
  lap('routes and resolvers')
  unitCall = 0
  const units = unitParts(outlines, lap, progress, outlineProgress)
  const kept = new Map([...entries].map(([p, entry]) => { use(projectOf.get(p)!); return [declarationKey(p, texts.get(p)!, projectOf.get(p)!, units), entry] }))
  keepUnits(units, new Map(), kept)
}

const sleeper = new Int32Array(new SharedArrayBuffer(4))
/**
 * This process's share of the declaration pass (see share), each file's part as the store keeps it, left in the share directory; then
 * the other processes' shares, waited for at most as long again as this one took. The state the pass wrote is cleared, so the pass replays
 * every share in path order, as from a store, and works out what no share holds itself (#624).
 */
function shareDeclarations(indexed: Array<{ p: string; project: Project; sf: TS.SourceFile }>, store: Map<string, string>, units: { global: string; parts?: Map<string, string> }, progress: () => void, lap: (name: string) => void): Map<string, string> {
  const { directory, part, parts } = share!, entries = new Map<string, string>()
  const written = [...STATE, symbolsByFile, declaredTables], size = (c: (typeof written)[number]) => (Array.isArray(c) ? c.length : c.size)
  if (written.some(size)) return entries
  const started = performance.now()
  indexed.forEach(({ p, project, sf }, i) => {
    if (i % parts !== part) return
    progress()
    use(project)
    const key = declarationKey(p, sf.text, project, units)
    if (store.has(key)) return
    tape = { answers: [], at: 0, replay: false }
    try {
      let made: ReturnType<typeof indexDeclarations> | undefined
      const writes = recordWrites(sf, () => { made = indexDeclarations(sf) })
      entries.set(key, storeEntry(p, tape.answers, writes, made!))
    } finally { tape = undefined }
  })
  for (const c of written) if (Array.isArray(c)) c.length = 0; else c.clear()
  try {
    const tmp = path.join(directory, `${part}.${process.pid}.tmp`)
    fs.writeFileSync(tmp, [...entries].map(([k, v]) => `${k}\t${v}`).join('\n'))
    fs.renameSync(tmp, path.join(directory, String(part)))
  } catch { /* the others work these files out themselves */ }
  lap('declaration share')
  const until = 2 * performance.now() - started
  for (let q = 0; q < parts; q++) {
    if (q === part) continue
    const file = path.join(directory, String(q))
    while (!fs.existsSync(file) && performance.now() < until) { progress(); Atomics.wait(sleeper, 0, 0, 2) }
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) { const tab = line.indexOf('\t'); if (tab > 0) entries.set(line.slice(0, tab), line.slice(tab + 1)) }
    } catch { /* not there in time: the pass works its files out */ }
  }
  lap('declaration wait')
  return entries
}

/**
 * Function bodies no other file can see (cutsOf's cuts), which a file the index neither analyses nor indexes again may be parsed without
 * (#687): each body's text inside its braces is read as blanks, line breaks kept, so every node outside it keeps its position. A body is
 * left whole when it holds a node a pass over every file may read (a route site, a GraphQL root, an `import()`), what makes the file a
 * module (`import.meta`), when another file's pass
 * reads into it (a constructor's `super({ ... })`, which the VS Code pass reads; a first top-level `return x`, which expressReceiver
 * follows), or, where the program holds Pulumi or Prisma, a `new` or a Prisma Client call (`n`). Kept in the outline store by the file's
 * path, how it parses and its text.
 */
type Blanks = { r: Array<[number, number]>; n: boolean }
const parseKeys = new WeakMap<TS.SourceFile, string>()
/** The files parsed with blank bodies, by absolute path; and those that must be parsed whole from now on. */
const blankedFiles = new Map<string, TS.SourceFile>(), parseWhole = new Set<string>()
/** The files read blank whose blank bodies hold a `new` or a Prisma Client call. */
const siteBlanks = new Set<string>()
/** How many analyze requests of this index held a file read blank. */
let blankRequests = 0
let reparsing = false
const blankKey = (parseKey: string, text: string) => `b${createHash('sha256').update(parseKey).update('\0').update(text).digest('hex')}`
const blankable = (fileName: string) => /\.(ts|tsx|mts|cts)$/.test(fileName) && !/\.d\.[cm]?ts$/.test(fileName) && inWorkspace(fileName) && !sfcs.has(fileName)
/** A workspace source as the compiler host would parse it, with its blank bodies (see Blanks) when the store has them; undefined leaves it to the host. */
function parseSource(fileName: string, languageVersion: TS.ScriptTarget | TS.CreateSourceFileOptions, parsed: string, host: TS.CompilerHost): TS.SourceFile | undefined {
  // A warm process parses whole: a file it keeps may be analysed by a later index, and whole is what blank bodies stand in for.
  if (!outlineStore || share || serving || !blankable(fileName)) return undefined
  let text: string | undefined
  try { text = host.readFile(fileName) } catch { return undefined }
  if (text === undefined) return undefined
  const raw = parseWhole.has(fileName) ? undefined : outlineStore.get(blankKey(`${rel(fileName)}|${parsed}`, text))
  let blanks: Blanks | undefined
  try { blanks = raw === undefined ? undefined : JSON.parse(raw) } catch { /* parsed whole */ }
  if (!blanks?.r.length) return ts.createSourceFile(fileName, text, languageVersion)
  let out = '', at = 0
  for (const [start, end] of blanks.r) { out += text!.slice(at, start) + text!.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' '); at = end }
  const sf = ts.createSourceFile(fileName, out + text!.slice(at), languageVersion)
  // Everything reads the file's own text; only the parser saw the blanks.
  ;(sf as { text: string }).text = text!
  blankedFiles.set(fileName, sf)
  if (blanks.n) siteBlanks.add(fileName)
  return sf
}
/** The bodies of a file parsed whole that may be read as blanks on a later index, and whether any holds a `new` or a Prisma Client call. */
function blanksOf(sf: TS.SourceFile): Blanks {
  const r: Array<[number, number]> = []
  let n = false
  if ((sf as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length) return { r, n }
  // Whether a subtree holds a node that keeps its body whole, and whether it holds a `new` or a Prisma Client call.
  const pinned = (node: TS.Node): { pin: boolean; site: boolean } => {
    let pin = false, site = false
    const walk = (x: TS.Node): void => {
      if (pin) return
      if (isRouteSite(x) || (ts.isPropertyAssignment(x) && GRAPHQL_ROOTS.has(keyName(x.name, sf))) || (ts.isCallExpression(x) && x.expression.kind === ts.SyntaxKind.SuperKeyword && x.arguments[0] && ts.isObjectLiteralExpression(x.arguments[0]))) { pin = true; return }
      if (ts.isNewExpression(x) || prismaShape(x)) site = true
      ts.forEachChild(x, walk)
    }
    walk(node)
    return { pin, site }
  }
  const visit = (node: TS.Node): void => {
    const body = ts.isFunctionLike(node) && 'body' in node ? (node as { body?: TS.Node }).body : undefined
    const hidden = body && ts.isBlock(body) && (ts.isConstructorDeclaration(node)
      ? !node.parent.members.some((m) => ts.isPropertyDeclaration(m) && !m.type && !m.initializer)
      : ts.isSetAccessor(node) || !!(node as TS.SignatureDeclaration).type)
    if (hidden && body) {
      const start = body.getStart(sf), first = body.statements.find(ts.isReturnStatement)?.expression
      if (sf.text[start] === '{' && sf.text[body.end - 1] === '}' && !(first && ts.isIdentifier(first)) && !/\bimport\s*[(.]/.test(sf.text.slice(body.pos, body.end))) {
        const { pin, site } = pinned(body)
        if (!pin) { r.push([start + 1, body.end - 1]); n ||= site; return }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { r, n }
}
/**
 * Parses the files given whole from now on, in every program that read them blank: each program is made again from the one before, which
 * keeps every other file as it was, and gets a new checker.
 */
function parseWholly(fileNames: Iterable<string>): void {
  const now = new Set([...fileNames].filter((f) => blankedFiles.has(f)))
  if (!now.size) return
  for (const f of now) { parseWhole.add(f); blankedFiles.delete(f); siteBlanks.delete(f) }
  for (const [key, sf] of sourceFiles) if (now.has(sf.fileName)) sourceFiles.delete(key)
  const current = projects.find((p) => p.program === program)
  reparsing = true
  try {
    for (const project of projects) {
      if (![...now].some((f) => project.program.getSourceFile(f))) continue
      project.program = ts.createProgram({ rootNames: project.program.getRootFileNames(), options: project.program.getCompilerOptions(), host: project.host, oldProgram: project.program })
      project.checker = seeded(project.program)
    }
  } finally { reparsing = false }
  if (current) use(current)
}

/**
 * Each workspace file's outline as closureParts reads it (#687): its digest (o), whether others see it without an import (s, null when this
 * TypeScript cannot say), the digest of what of it they see (g, when s; see seenUnimported), its shape, and the words of its whole text (w);
 * words are ids into the store's vocabulary. Kept in the store by outlineKey, which holds all that it is worked out from, so an unchanged
 * file is not walked again.
 */
type Outline = { o: string; s: boolean | null; g?: string; shape: Shape; w: number[] }
const OUTLINE_FILE = 'typescript-outlines.json'
let outlineStore: Map<string, string> | undefined
const outlinesKept = new Map<string, string>()
/** The words outline records name by id: the store's, in order, then any a file read now adds. */
// shortcut: the vocabulary only grows until the adapter's build changes (a new store); rebuild it from the kept records if it grows large.
let outlineVocab: Map<string, number> | undefined
const VOCAB_KEY = 'vocab'
function wordsOf(records: Map<string, string> | undefined): Map<string, number> {
  const vocab = new Map<string, number>()
  try { for (const w of JSON.parse(records?.get(VOCAB_KEY) ?? '[]') as string[]) vocab.set(w, vocab.size) } catch { records?.clear() }
  return vocab
}
const parseOutline = (raw: string | undefined): Outline | undefined => { try { return raw === undefined ? undefined : JSON.parse(raw) } catch { return undefined } }
/** Everything a file's outline is worked out from: its program, path, text, how it parsed, the sites in it a pass over every file reads (globalSites), and where its imports resolve. */
function outlineKey(i: number, sf: TS.SourceFile, resolved: Array<{ pos: number; token: string }>): string {
  const parsed = [sf.languageVersion, sf.languageVariant, (sf as { scriptKind?: number }).scriptKind, sf.impliedNodeFormat ?? null, ts.isExternalModule(sf), sf.isDeclarationFile]
  // JSON text holds no raw \0, so the text after one is not confused with the rest.
  return createHash('sha256').update(JSON.stringify([i, rel(sf.fileName), parsed, globalSites.get(rel(sf.fileName)) ?? [], resolved])).update('\0').update(sf.text).digest('hex')
}

/**
 * A warm process's cache units of its last closureParts call (#687): each outline entry's print (its outlineKey, which holds everything
 * the entry is worked out from, and whether this index lists it), and each root's part with its own print. A part worked out from a
 * closure is a function of the prints of the files in it, so a root none of whose files' prints changed keeps its part; one past MAX_CLOSURE
 * (no part kept) reaches as many files as before, and its part is read from this call's reach digests. Kept by the call's place in
 * the index: the second call, after routes, reads the sites the first did not, so each is compared with the same call of the last index.
 */
const lastUnits: Array<{ prints: Set<string>; parts: Map<string, { print: string; part?: string; reach?: string }>; texts?: Map<string, string> } | undefined> = []
let unitCall = 0
/**
 * What each analysed file can read of the workspace (#31): its imports' outlines, as unitKeys reads them, and the outlines of every file
 * whose declarations any file can see without an import (`global`). No parts where this TypeScript does not say which modules a file imports.
 */
function closureParts(lap: (name: string) => void, progress: (message: string) => void, outlineProgress: () => void): { global: string; parts?: Map<string, string> } {
  const read = outlineReader()
  projects.forEach((project, i) => readOutlines(read, project, i, outlineProgress))
  lap('outlines')
  return unitParts(read, lap, progress, outlineProgress)
}

/**
 * A workspace file as closureParts reads it: the file itself, or in a cold index that releases each program its parse key (#1303), the same
 * for every program that parses it alike, as sourceFiles shares one file between them.
 */
type View = unknown
/** Where each program read each workspace file it holds, as View, by absolute path: kept as each program is released (#1303). */
const viewsOf = new Map<Project, Map<string, View>>()
const viewOf = (sf: TS.SourceFile): View => (viewsOf.size ? parseKeys.get(sf) ?? sf : sf)
/** The View of a file a project holds, or undefined. */
const viewIn = (project: Project, abs: string): View => viewsOf.get(project)?.get(abs) ?? (viewsOf.size ? undefined : project.program.getSourceFile(abs))
/** An import of a file as closureParts reads it: the View it resolves to, how, and the names namespaceOf and holderOf read from its text. */
type ImportOf = { dep: View; edge: Edge; ns?: { text: string; exported: boolean }; holder?: string }
type OutlineReader = ReturnType<typeof outlineReader>
function outlineReader() {
  const digest = createHash('sha256').update(JSON.stringify(files.map((f) => f.path).sort()))
  // A file listed here is one importTarget resolves to; one the compiler reads but this index does not hold is `not_indexed` (#735).
  const listed = new Set(files.map((f) => f.path))
  // The paths of the files are not part of it: a file's unit reads how its own imports resolve instead (#735).
  const global = createHash('sha256')
  const outlines = new Map<View, string>(), shapes = new Map<View, Shape>(), words = new Map<View, number[]>()
  // A file shared by several projects is read once, as the project that owns it sees it, else as the first that reads it (#751).
  const views = new Set<View>(), prints = new Map<View, string>(), names = new Map<View, string>(), imports = new Map<View, ImportOf[]>()
  const records = storeDir ? (outlineStore ??= readStore(OUTLINE_FILE)) : undefined
  const vocab = outlineVocab ??= wordsOf(records)
  return { digest, listed, global, outlines, shapes, words, views, prints, names, imports, records, vocab, bounded: true }
}
/** Reads the outlines of the workspace files of one program, the `i`th, that no other program reads as its owner does. */
function readOutlines(reader: OutlineReader, project: Project, i: number, outlineProgress: () => void): void {
  const { digest, listed, global, outlines, shapes, words, views, prints, names, imports, records, vocab } = reader
  {
    for (const sf of [...project.program.getSourceFiles()].filter((f) => inWorkspace(f.fileName)).sort((a, b) => (a.fileName < b.fileName ? -1 : 1))) {
      const owner = projectOf.get(rel(sf.fileName)), at = viewOf(sf)
      if (views.has(at) || (owner && owner !== project && viewIn(owner, sf.fileName) === at)) continue
      views.add(at)
      names.set(at, sf.fileName)
      imports.set(at, importsOf(project, sf))
      outlineProgress()
      const resolved = resolutionsOf(project, sf, listed)
      const key = records && outlineKey(i, sf, resolved)
      const raw = key ? records!.get(key) : undefined, read = parseOutline(raw)
      let record = read
      if (!record) {
        const cuts = cutsOf(sf)
        const shape = shapeOf(sf, `${i}\0${rel(sf.fileName)}`, cuts, vocab, resolved.filter((r) => !cuts?.some(([a, b]) => r.pos >= a && r.pos < b)))
        const o = createHash('sha256').update(`\0${i}\0${rel(sf.fileName)}\0${cuts ? textOf(sf.text, 0, sf.text.length, cuts) : sf.text}`).digest('hex'), s = globalScope(sf) ?? null
        record = { o, s, ...(s ? { g: seenUnimported(sf, o, shape, vocab) } : {}), shape, w: [...new Set(tokenIds(sf.text, vocab))] }
      }
      if (key) { outlinesKept.set(key, read ? raw! : JSON.stringify(record)); prints.set(at, `${key}${Number(listed.has(rel(sf.fileName)))}`) }
      const parseKey = records && blankable(sf.fileName) ? parseKeys.get(sf) : undefined
      if (parseKey) {
        const b = blankKey(parseKey, sf.text), kept = records!.get(b)
        // A file read blank has its record; one read whole is walked for its bodies once.
        if (kept !== undefined || blankedFiles.get(sf.fileName) !== sf) outlinesKept.set(b, kept ?? JSON.stringify(blanksOf(sf)))
      }
      outlines.set(at, record.o)
      shapes.set(at, record.shape)
      words.set(at, record.w)
      digest.update(record.o)
      if (record.s === null) reader.bounded = false
      else if (record.s) global.update(record.g ?? record.o)
    }
  }
}
/** What a file's imports are, as depsOf reads them: what each resolves to in the program, and the text namespaceOf and holderOf read. */
function importsOf(project: Project, sf: TS.SourceFile): ImportOf[] {
  const imports = (sf as unknown as { imports: readonly TS.StringLiteralLike[] }).imports
  const resolve = (project.program as unknown as { getResolvedModule(f: TS.SourceFile, name: string, mode: TS.ResolutionMode): { resolvedModule?: TS.ResolvedModuleFull } | undefined }).getResolvedModule
  if (!Array.isArray(imports) || typeof resolve !== 'function') return []
  return imports.map((lit, i) => {
    const to = resolve.call(project.program, sf, lit.text, project.program.getModeForResolutionAtIndex(sf, i))?.resolvedModule?.resolvedFileName
    const dep = to && project.program.getSourceFile(to), edge = edgeOf(lit)
    if (edge !== 'whole') return { dep: dep && viewOf(dep), edge }
    // namespaceOf: a top-level `import * as NS` or `export * as NS`, by NS as written.
    const p = lit.parent as TS.Node | undefined
    const b = p && p.parent === sf ? (ts.isImportDeclaration(p) ? p.importClause?.namedBindings : ts.isExportDeclaration(p) ? p.exportClause : undefined) : undefined
    const text = b && (ts.isNamespaceImport(b) || ts.isNamespaceExport(b)) ? b.name.text : undefined
    const ns = text === undefined ? undefined : { text, exported: ts.isExportDeclaration(p!) || sf.statements.some((s) => ts.isExportDeclaration(s) && !s.moduleSpecifier && !!s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.some((e) => !e.propertyName && e.name.text === text)) }
    // holderOf: the first name of the top-level declaration whose text holds the import.
    let s: TS.Node = lit
    while (s.parent && s.parent !== sf) s = s.parent
    const holder = s.parent === sf ? (hasModifier(s, ts.SyntaxKind.DefaultKeyword) ? [] : declaredNames(s as TS.Statement))[0] : undefined
    return { dep: dep && viewOf(dep), edge, ns, holder }
  })
}
/** Each analysed file's cache unit part, from the outlines read (closureParts). */
function unitParts(outline: OutlineReader, lap: (name: string) => void, progress: (message: string) => void, outlineProgress: () => void): { global: string; parts?: Map<string, string> } {
  const { digest, listed, global, outlines, shapes, words, prints, names, imports, records, vocab } = outline
  outlineDigest = digest.digest('hex')
  const slot = unitCall++, memo = serving && records ? lastUnits[slot] ?? lastUnits[slot - 1] : undefined
  lastUnits[slot] = undefined
  if (!outline.bounded) return { global: '' }
  // Each file's unit is keyed by what it can read of the workspace files it imports, directly or through others, and by the outlines of
  // every file whose declarations any file can see without an import (FR1122). Of an imported file that is its outline less the top-level
  // declarations no name the importer can reach spells: an appended export, or a parameter added to a function, re-analyses the files
  // that name it, directly or through a declaration they name, and no other importer (#31). A file imported whole (`import * as`, `import()`,
  // `require`) gives all of its declarations, and so does each file it re-exports with `export *`. One held by a top-level declaration
  // (`const load = () => import('./x')`) gives them only when that declaration is read: an importer naming only the file's other
  // declarations reads neither (#1259). A top-level `import * as NS` or `export * as NS` is a declaration of NS with no text of its own:
  // it gives them only when a name read spells NS (#1271).
  const globalDigest = global.digest('hex'), parts = new Map<string, string>()
  const order = [...outlines.keys()], number = new Map(order.map((f, i) => [f, i]))
  const fileChunks: number[][] = [], chunkFile: number[] = [], chunkHash: string[] = [], chunkTokens: number[][] = [], chunksNamed = new Map<number, number[]>()
  order.forEach((sf, i) => {
    outlineProgress()
    fileChunks.push(shapes.get(sf)!.chunks.map((c) => {
      const id = chunkFile.push(i) - 1
      chunkHash.push(c.hash)
      chunkTokens.push(c.tokens)
      for (const n of c.names) chunksNamed.set(n, [...(chunksNamed.get(n) ?? []), id])
      return id
    }))
  })
  // Each edge's third item is the chunk of the top-level declaration whose text holds the import, else -1; heldWholes lists the files
  // each such chunk imports whole.
  const edges: Array<Array<[number, Edge, number]> | undefined> = [], heldWholes = new Map<number, number[]>()
  // The chunk each top-level `import * as NS` or `export * as NS` adds to its file: NS's id, and whether other files can name it.
  const namespaces = new Map<number, { name: number; exported: boolean }>()
  const depsOf = (sf: View): Array<[number, Edge, number]> => {
    const at = number.get(sf)!
    let out = edges[at]
    if (!out) {
      out = imports.get(sf)!.flatMap((lit): Array<[number, Edge, number]> => {
        const dep = lit.dep
        if (!dep || !number.has(dep)) return []
        const edge = lit.edge, ns = edge === 'whole' ? namespaceOf(lit) : undefined
        let held = edge === 'whole' && !ns ? holderOf(at, lit) : -1
        if (ns) {
          held = chunkFile.push(at) - 1
          chunkHash.push('')
          chunkTokens.push([])
          fileChunks[at]!.push(held)
          chunksNamed.set(ns.name, [...(chunksNamed.get(ns.name) ?? []), held])
          namespaces.set(held, ns)
        }
        if (held >= 0) heldWholes.set(held, [...(heldWholes.get(held) ?? []), number.get(dep)!])
        return [[number.get(dep)!, edge, held]]
      })
      edges[at] = out
    }
    return out
  }
  // The name a top-level `import * as NS` or `export * as NS` binds, when the vocabulary spells it as one word; exported when other files
  // can import NS, as `export { NS }` lets them.
  const namespaceOf = (lit: ImportOf): { name: number; exported: boolean } | undefined => {
    const name = lit.ns && vocab.get(lit.ns.text)
    return name === undefined ? undefined : { name, exported: lit.ns!.exported }
  }
  // The chunk of the top-level declaration whose text holds an import, found by its first name as shapeOf names chunks; -1 for one in `rest`.
  const holderOf = (at: number, lit: ImportOf): number => {
    const name = lit.holder
    const id = name === undefined ? undefined : vocab.get(name)
    return (id === undefined ? undefined : chunksNamed.get(id)?.find((c) => chunkFile[c] === at && chunkHash[c])) ?? -1
  }
  // Files that import each other in a cycle read the same files: what they read is worked out once per cycle, and each file adds only the
  // declarations its own text names (#751). The key is the same function of what the file can read as when it was worked out per file.
  const cycle = cyclesOf(order.length, (i) => depsOf(order[i]!).map(([d]) => d))
  // A warm process works out again only the parts of roots that reach a file whose print is new: a file whose closure held a changed
  // file reaches it still, through files that did not change and so import as they did (#687).
  const print = order.map((sf) => prints.get(sf)!)
  const stale = new Uint8Array(order.length)
  const importers: number[][] = order.map(() => [])
  if (memo) {
    order.forEach((_, i) => { for (const [d] of edges[i]!) importers[d]!.push(i) })
    const stack = order.flatMap((_, i) => (memo.prints.has(print[i]!) ? [] : [i]))
    for (const i of stack) stale[i] = 1
    while (stack.length) for (const j of importers[stack.pop()!]!) if (!stale[j]) { stale[j] = 1; stack.push(j) }
  }
  const nextParts = new Map<string, { print: string; part?: string; reach?: string }>()
  let worked = 0
  // A cycle's files in a row, so each cycle's closure is worked out once.
  const roots = [...projectOf].flatMap(([p, project]) => {
    const root = viewIn(project, path.join(workspace, p))
    return root && number.has(root) ? [{ p, project, root, at: cycle[number.get(root)!]! }] : []
  }).sort((a, b) => a.at - b.at)
  // One set of arrays for every closure, cleared through the entries a closure set: a closure costs its own size, not the workspace's.
  const seen = new Uint8Array(order.length), whole = new Uint8Array(order.length), included = new Uint8Array(chunkFile.length), demanded = new Uint8Array(vocab.size)
  // The file whose import made each file read whole, for the debug line on a key that changed.
  const wholeVia = new Int32Array(order.length)
  type Marks = { wholes: number[]; includes: number[]; demands: number[] }
  // The names a text spells, each declaration of the closure one of them names, and by fixpoint those spelled by each declaration
  // read; a file read whole gives every declaration. Each mark goes in `into`, so a closure's or a root's marks are cleared through it.
  const reader = (into: Marks) => {
    const queue: number[] = []
    const demand = (tokens: number[]) => { for (const t of tokens) if (t < demanded.length && !demanded[t]) { demanded[t] = 1; into.demands.push(t); queue.push(t) } }
    const include = (c: number): void => {
      if (included[c]) return
      included[c] = 1
      into.includes.push(c)
      demand(chunkTokens[c]!)
      for (const d of heldWholes.get(c) ?? []) all(d, chunkFile[c]!)
    }
    const all = (i: number, via: number): void => {
      if (whole[i] || !seen[i]) return
      whole[i] = 1
      wholeVia[i] = via
      into.wholes.push(i)
      for (const c of fileChunks[i]!) include(c)
      for (const [d, e] of edges[i]!) if (e === 'star') all(d, via)
    }
    const drain = () => { while (queue.length) for (const c of chunksNamed.get(queue.pop()!) ?? []) if (seen[chunkFile[c]!]) include(c) }
    return { demand, all, drain }
  }
  const unmark = (m: Marks) => { for (const i of m.wholes) whole[i] = 0; for (const c of m.includes) included[c] = 0; for (const t of m.demands) demanded[t] = 0 }
  // Roots whose key changed in a warm process, by the first file they read whole that changed and the file whose import reads it (#1259).
  const causes = new Map<string, { first: string; n: number }>()
  const listedAt = order.map((sf) => Number(listed.has(rel(names.get(sf)!))))
  let base: (Marks & { at: number; closure: number[]; digest?: string }) | undefined
  let reach: string[] | undefined, read: ReturnType<typeof readable> | undefined
  // Each file's reach text by its print, a digest of each of its three parts, to compare with the last call's (#1271).
  const texts = new Map<string, string>()
  // shortcut: past MAX_CLOSURE files the key is every outline the file reaches that any closure could read, so a signature edit re-analyses every file that reaches it, not only those naming it; work out the names incrementally if that costs too much.
  // The root reads its own declarations, so every file one of them imports whole as well (#1259).
  const reachOf = (r: number) => {
    read ??= readable(order, shapes, words, fileChunks, chunkHash, chunkTokens, edges, listedAt, namespaces)
    reach ??= reachDigests(order.length, cycle, (i) => edges[i]!.map(([d]) => d), (i) => {
      const text = read!.text(i)
      if (serving && records) texts.set(print[i]!, text.map((t) => createHash('sha256').update(t).digest('hex').slice(0, 16)).join(''))
      return text.join('')
    })
    return `reach:${reach[cycle[r]!]}${edges[r]!.flatMap(([d, e, h]) => (e === 'whole' && h >= 0 ? [read!.whole(d)] : [])).join('')}`
  }
  for (const { p, project, root, at } of roots) {
    progress('Computing TypeScript cache units')
    const r = number.get(root)!, kept = memo && !stale[r] ? memo.parts.get(p) : undefined
    if (kept && kept.print === print[r]) {
      const part = kept.part ?? reachOf(r)
      parts.set(p, part)
      nextParts.set(p, kept.part ? kept : { print: kept.print, reach: part })
      continue
    }
    worked++
    if (base?.at !== at) {
      if (base) { for (const i of base.closure) seen[i] = 0; unmark(base) }
      const closure = [r], stack = [root]
      seen[r] = 1
      while (stack.length && closure.length <= MAX_CLOSURE) for (const [d] of depsOf(stack.pop()!)) if (!seen[d]) { seen[d] = 1; closure.push(d); stack.push(order[d]!) }
      base = { at, closure, wholes: [], includes: [], demands: [] }
      if (closure.length <= MAX_CLOSURE) {
        closure.sort((a, b) => a - b)
        const { demand, all, drain } = reader(base)
        // The names the closure's outlines spell outside their declarations, and the files they import whole there.
        for (const i of closure) { demand(shapes.get(order[i]!)!.restTokens); for (const [d, e, h] of edges[i]!) if (e === 'whole' && h < 0) all(d, i) }
        drain()
        // In the order the files were numbered.
        const digest = createHash('sha256')
        for (const i of closure) {
          digest.update(`${shapes.get(order[i]!)!.rest}${listedAt[i]}`)
          for (const c of fileChunks[i]!) if (included[c] && chunkHash[c]) digest.update(chunkHash[c]!)
        }
        base.digest = digest.digest('hex')
      }
    }
    if (base.digest === undefined) { const part = reachOf(r); parts.set(p, part); nextParts.set(p, { print: print[r]!, reach: part }); continue }
    // The declarations of the closure only this file's own text names: added to the cycle's, then taken out again.
    const mine: Marks = { wholes: [], includes: [], demands: [] }, { demand, drain } = reader(mine)
    demand(words.get(root)!)
    drain()
    const part = `${base.digest}${[...mine.includes].sort((a, b) => a - b).map((c) => chunkHash[c]).join('')}`
    const was = memo?.parts.get(p)?.part
    if (was !== undefined && was !== part) {
      const i = base.closure.find((i) => whole[i] && !memo!.prints.has(print[i]!))
      const why = i === undefined ? undefined : `${rel(names.get(order[i]!)!)} whole through the import in ${rel(names.get(order[wholeVia[i]!]!)!)}`
      if (why) { const c = causes.get(why); if (c) c.n++; else causes.set(why, { first: p, n: 1 }) }
    }
    unmark(mine)
    parts.set(p, part)
    nextParts.set(p, { print: print[r]!, part })
  }
  // Why a warm process works out a root's declarations again when it reads a changed file whole, which an edit anywhere in it reaches (#1259).
  for (const [why, { first, n }] of [...causes].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `declaration keys of ${n} files changed, ${first} first: they read ${why}` } })
  }
  // A file whose reach text changed though its print did not (#1271): it reads a changed file whole, or another file names more or fewer of
  // its declarations. Each reach-keyed root whose part changed is counted under the first such file it reaches.
  if (memo?.texts && texts.size) {
    const shifted = order.flatMap((_, i) => { const was = memo.texts!.get(print[i]!); return was !== undefined && was !== texts.get(print[i]!) ? [i] : [] })
    const label = new Int32Array(order.length).fill(-1)
    for (const x of shifted) {
      if (label[x]! >= 0) continue
      const stack = [x]
      label[x] = x
      while (stack.length) for (const j of importers[stack.pop()!]!) if (label[j]! < 0) { label[j] = x; stack.push(j) }
    }
    // The first changed file a file reads whole, through `export *` and what the declarations of a file read whole import whole.
    const why = (x: number): string | undefined => {
      const seen = new Set<number>(), stack = edges[x]!.flatMap(([d, e]) => (e === 'whole' ? [d] : []))
      while (stack.length) {
        const f = stack.pop()!
        if (seen.has(f)) continue
        seen.add(f)
        if (!memo.prints.has(print[f]!)) return `${rel(names.get(order[x]!)!)} reads ${rel(names.get(order[f]!)!)} whole`
        for (const [g, e, h] of edges[f]!) if (e === 'star' || (e === 'whole' && h >= 0)) stack.push(g)
      }
      return undefined
    }
    // One line per edit (#1282): a barrel edit changes the key of hundreds of roots, and a line for each drowned the log.
    const changed: { p: string; x: number }[] = []
    for (const { p, root } of roots) {
      const x = label[number.get(root)!]!, now = nextParts.get(p)?.reach, was = memo.parts.get(p)?.reach
      if (x < 0 || now === undefined || was === undefined || now === was) continue
      changed.push({ p, x })
    }
    if (changed.length) {
      const x = changed[0]!.x
      send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `${changed.length} reach-keyed roots changed, first ${changed.slice(0, 3).map((c) => c.p).join(', ')}: ${why(x) ?? `the declarations other files name of ${rel(names.get(order[x]!)!)} changed`}` } })
    }
    // Text that changed with no change to a file it reads whole: another file names more or fewer of its declarations, or state of this
    // process leaked into it, which a warm index with no edit must never show.
    const quiet = shifted.filter((x) => why(x) === undefined)
    if (quiet.length) {
      const x = quiet[0]!, was = memo.texts.get(print[x]!)!, now = texts.get(print[x]!)!
      const part = ['its own outline', 'which of its declarations other files name', 'which files it reads whole'].filter((_, k) => was.slice(16 * k, 16 * k + 16) !== now.slice(16 * k, 16 * k + 16)).join(' and ')
      send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `reach text of ${quiet.length} files changed with no change to a file they read whole, ${rel(names.get(order[x]!)!)} first: ${part}` } })
    }
  }
  if (serving && records) lastUnits[slot] = { prints: new Set(print), parts: nextParts, ...(texts.size ? { texts } : {}) }
  // How many roots' parts were worked out rather than kept, for `--timings` readers and tests (#687).
  send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `cache units worked out ${worked} of ${roots.length} files` } })
  lap('cache units')
  return { global: globalDigest, parts }
}

/** Strongly connected components of a graph of n nodes: nodes on one cycle share a number (Tarjan's algorithm, without recursion). */
function cyclesOf(n: number, next: (v: number) => number[]): Int32Array {
  const comp = new Int32Array(n), index = new Int32Array(n).fill(-1), low = new Int32Array(n), onStack = new Uint8Array(n), stack: number[] = []
  const work: Array<{ v: number; out: number[]; at: number }> = []
  let counter = 0, count = 0
  const enter = (v: number) => { index[v] = low[v] = counter++; stack.push(v); onStack[v] = 1; work.push({ v, out: next(v), at: 0 }) }
  for (let s = 0; s < n; s++) {
    if (index[s]! >= 0) continue
    enter(s)
    while (work.length) {
      const top = work[work.length - 1]!, v = top.v
      if (top.at < top.out.length) {
        const w = top.out[top.at++]!
        if (index[w]! < 0) enter(w)
        else if (onStack[w]) low[v] = Math.min(low[v]!, index[w]!)
        continue
      }
      work.pop()
      if (work.length) { const u = work[work.length - 1]!.v; low[u] = Math.min(low[u]!, low[v]!) }
      if (low[v] === index[v]) { let w: number; do { w = stack.pop()!; onStack[w] = 0; comp[w] = count } while (w !== v); count++ }
    }
  }
  return comp
}

/**
 * What each file gives the files that reach it past MAX_CLOSURE: its `rest`, and each top-level declaration a closure could read. A closure
 * reads a declaration when a name it demands spells one of the declaration's names, and it demands only names some other file's text, or
 * another part of the declaring file's outline, spells; so a declaration no such text names, as an export just appended, is left out (#1167).
 * A file imported whole gives every declaration of its own and of each file it re-exports with `export *`, as `all` does in closureParts;
 * one a declaration imports whole, only when that declaration is read.
 */
function readable(order: View[], shapes: Map<View, Shape>, words: Map<View, number[]>, fileChunks: number[][], chunkHash: string[], chunkTokens: number[][], edges: Array<Array<[number, Edge, number]> | undefined>, listedAt: number[], namespaces: Map<number, { name: number; exported: boolean }>): { text: (i: number) => [string, string, string]; whole: (d: number) => string } {
  const spelling = new Map<number, number>()
  for (const sf of order) for (const t of words.get(sf)!) spelling.set(t, (spelling.get(t) ?? 0) + 1)
  const wholes = new Map<number, string>()
  const whole = (d: number): string => {
    let out = wholes.get(d)
    if (out === undefined) {
      const h = createHash('sha256'), seen = new Set([d]), stack = [d]
      // Read whole, a file's declarations are all read, and so is every file one of them imports whole.
      while (stack.length) { const f = stack.pop()!; for (const c of fileChunks[f]!) h.update(chunkHash[c]!); for (const [g, e, held] of edges[f]!) if ((e === 'star' || (e === 'whole' && held >= 0)) && !seen.has(g)) { seen.add(g); stack.push(g) } }
      wholes.set(d, out = h.digest('hex'))
    }
    return out
  }
  // In three parts: the file's own outline, the declarations of it read, and the files read whole.
  const text = (i: number): [string, string, string] => {
    const shape = shapes.get(order[i]!)!, own = new Map<number, number>()
    for (const tokens of [shape.restTokens, ...shape.chunks.map((c) => c.tokens)]) for (const t of new Set(tokens)) own.set(t, (own.get(t) ?? 0) + 1)
    const read = new Set(shape.chunks.flatMap((c, k) => (c.names.some((t) => (spelling.get(t) ?? 0) > 1 || (own.get(t) ?? 0) > Number(c.tokens.includes(t))) ? [fileChunks[i]![k]!] : [])))
    // A file imported whole by a declaration is read only when that declaration is (#1259); one by `import * as NS` when `rest` or a
    // declaration read spells NS, or when NS is exported (`export * as NS`, `export { NS }`) and another file spells it (#1271).
    const spelled = (ns: { name: number; exported: boolean }) => (ns.exported && (spelling.get(ns.name) ?? 0) > 1) ||
      shape.restTokens.includes(ns.name) || [...read].some((c) => chunkTokens[c]!.includes(ns.name))
    const reads = (h: number) => h < 0 || read.has(h) || (namespaces.has(h) && spelled(namespaces.get(h)!))
    return [`${shape.rest}${listedAt[i]}`, [...read].map((c) => chunkHash[c]).join(''), edges[i]!.flatMap(([d, e, h]) => (e === 'whole' && reads(h) ? [whole(d)] : [])).join('')]
  }
  return { text, whole }
}

/**
 * For each strongly connected component, a digest of the text of every node it reaches: its own nodes' and those of the components it
 * points to, which Tarjan's algorithm numbers lower. Linear in the graph, where walking each node's closure is quadratic.
 */
function reachDigests(n: number, comp: Int32Array, next: (v: number) => number[], text: (v: number) => string): string[] {
  const nodes: number[][] = []
  for (let v = 0; v < n; v++) (nodes[comp[v]!] ??= []).push(v)
  const out: string[] = []
  for (let c = 0; c < nodes.length; c++) {
    const h = createHash('sha256'), below = new Set<string>()
    for (const v of nodes[c] ?? []) { h.update(text(v)); for (const w of next(v)) if (comp[w] !== c) below.add(out[comp[w]!]!) }
    for (const d of [...below].sort()) h.update(d)
    out[c] = h.digest('hex')
  }
  return out
}

/** How a file imports another: by the names it spells, re-exporting all of it (`export *`), or as one object whose every export it can read. */
type Edge = 'named' | 'star' | 'whole'
function edgeOf(lit: TS.StringLiteralLike): Edge {
  const p = lit.parent as TS.Node | undefined
  if (p && ts.isImportDeclaration(p)) return p.importClause?.namedBindings && ts.isNamespaceImport(p.importClause.namedBindings) ? 'whole' : 'named'
  if (p && ts.isExportDeclaration(p)) return !p.exportClause ? 'star' : ts.isNamespaceExport(p.exportClause) ? 'whole' : 'named'
  return 'whole'
}

/**
 * A file's outline split for its importers: `rest`, the hash of the file's header and of every statement that declares no top-level
 * name (imports, exports, default exports, any other statement), which every importer reads; and one chunk per top-level declaration,
 * which an importer reads only when a name it can reach spells one of the chunk's names. A renaming import or export is a chunk with no
 * hash, leading from the new name to the old. Names are interned in `vocab`. JavaScript and scripts are one `rest`, all of it read.
 */
type Shape = { rest: string; restTokens: number[]; chunks: Array<{ names: number[]; hash: string; tokens: number[] }> }
function shapeOf(sf: TS.SourceFile, prefix: string, cuts: Array<[number, number]> | undefined, vocab: Map<string, number>, resolved: Array<{ pos: number; token: string }>): Shape {
  const text = sf.text
  if (!/\.(ts|tsx|mts|cts)$/.test(sf.fileName) || !ts.isExternalModule(sf) || !sf.statements.length) {
    const whole = cuts ? textOf(text, 0, text.length, cuts) : text
    return { rest: createHash('sha256').update(`${prefix}\0${whole}${resolved.map((r) => r.token).join('')}`).digest('hex'), restTokens: tokenIds(whole, vocab), chunks: [] }
  }
  const id = (name: string) => vocab.get(name) ?? vocab.set(name, vocab.size).get(name)!
  const rest = createHash('sha256').update(`${prefix}\0${text.slice(0, sf.statements[0]!.getStart(sf))}`)
  const restTokens: number[] = [], chunks: Shape['chunks'] = []
  // Where the specifiers of a statement's imports resolve is read with the statement (#735); one outside any statement goes with the header.
  rest.update(resolved.filter((r) => !sf.statements.some((s) => r.pos >= s.pos && r.pos < s.end)).map((r) => r.token).join(''))
  sf.statements.forEach((s, i) => {
    const via = resolved.filter((r) => r.pos >= s.pos && r.pos < s.end).map((r) => r.token).join('')
    const part = textOf(text, i ? s.pos : s.getStart(sf), s.end, cuts ?? []) + via
    const names = hasModifier(s, ts.SyntaxKind.DefaultKeyword) ? [] : declaredNames(s)
    if (names.length) { chunks.push({ names: names.map(id), hash: createHash('sha256').update(`${prefix}\0${part}`).digest('hex'), tokens: tokenIds(part, vocab) }); return }
    rest.update(`\0${part}`)
    // An import or export spells names its importers must spell too, except a renaming one, whose new name leads to the old.
    if (!ts.isImportDeclaration(s) && !ts.isExportDeclaration(s)) { restTokens.push(...tokenIds(part, vocab)); return }
    const named = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : s.exportClause
    if (named && (ts.isNamedImports(named) || ts.isNamedExports(named))) {
      // A default import spells no name, so what a file exports as `default` every importer reads.
      for (const e of named.elements) if (e.propertyName) e.name.text === 'default' ? restTokens.push(id(e.propertyName.text)) : chunks.push({ names: [id(e.name.text)], hash: '', tokens: [id(e.propertyName.text)] })
    }
  })
  return { rest: rest.digest('hex'), restTokens, chunks }
}

/** What each import specifier of a file resolves to, by the position of its literal: the file's path in the workspace and whether this index lists it, or that it is outside the workspace or unresolved. */
function resolutionsOf(project: Project, sf: TS.SourceFile, listed: Set<string>): Array<{ pos: number; token: string }> {
  const imports = (sf as unknown as { imports: readonly TS.StringLiteralLike[] }).imports
  const resolve = (project.program as unknown as { getResolvedModule(f: TS.SourceFile, name: string, mode: TS.ResolutionMode): { resolvedModule?: TS.ResolvedModuleFull } | undefined }).getResolvedModule
  if (!Array.isArray(imports) || typeof resolve !== 'function') return []
  return imports.map((lit, i) => {
    const to = resolve.call(project.program, sf, lit.text, project.program.getModeForResolutionAtIndex(sf, i))?.resolvedModule?.resolvedFileName
    return { pos: lit.pos, token: `\0${lit.text}\0${to ? (inWorkspace(to) ? `${rel(to)}${Number(listed.has(rel(to)))}` : 'x') : ''}` }
  })
}

/** The top-level names a statement declares. */
function declaredNames(s: TS.Statement): string[] {
  if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEnumDeclaration(s)) return s.name ? [s.name.text] : []
  if (ts.isModuleDeclaration(s)) return ts.isIdentifier(s.name) ? [s.name.text] : []
  if (!ts.isVariableStatement(s)) return []
  const out: string[] = []
  const bind = (n: TS.BindingName): void => { if (ts.isIdentifier(n)) out.push(n.text); else for (const e of n.elements) if (!ts.isOmittedExpression(e)) bind(e.name) }
  for (const d of s.declarationList.declarations) bind(d.name)
  return out
}

/** The ids of the words a text spells, an escaped identifier (`a`) as the word it denotes. */
function tokenIds(text: string, vocab: Map<string, number>): number[] {
  const plain = text.includes('\\u') ? text.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (m, a, b) => { try { return String.fromCodePoint(parseInt(a ?? b, 16)) } catch { return m } }) : text
  const out: number[] = []
  for (const [w] of plain.matchAll(/[\p{L}\p{N}_$]+/gu)) out.push(vocab.get(w) ?? vocab.set(w, vocab.size).get(w)!)
  return out
}

/**
 * Whether a file declares what other files see without importing it: a script, an ambient module, an augmentation or a UMD global (`export as namespace`), or a node a pass
 * over every file reads (globalSites). Undefined when this TypeScript does not say which modules a file imports, so no unit is bounded.
 */
function globalScope(sf: TS.SourceFile): boolean | undefined {
  const internal = sf as unknown as { imports?: unknown; moduleAugmentations?: readonly unknown[]; ambientModuleNames?: readonly string[] }
  if (!Array.isArray(internal.imports) || !internal.moduleAugmentations || !internal.ambientModuleNames || typeof ((program ?? projects[0]?.program) as { getResolvedModule?: unknown } | undefined)?.getResolvedModule !== 'function') return undefined
  return !ts.isExternalModule(sf) || sf.statements.some(ts.isNamespaceExportDeclaration) || internal.moduleAugmentations.length > 0 || internal.ambientModuleNames.length > 0 || (globalSites.get(rel(sf.fileName))?.length ?? 0) > 0
}

/**
 * The digest of what other files see of a file without importing it (#1239), given its whole outline digest `o`: a module's `rest` (its
 * `declare module` blocks and every statement that declares no name) and its `declare global` block, with each top-level declaration
 * they name, directly or through another such declaration. An export appended beside them is read only by the files that import it. A
 * script, a JavaScript file and a module whose shape is one `rest` give all of it; a UMD global (`export as namespace`) or a file with a
 * node a pass over every file reads (globalSites) gives its whole outline.
 */
function seenUnimported(sf: TS.SourceFile, o: string, shape: Shape, vocab: Map<string, number>): string {
  if (sf.statements.some(ts.isNamespaceExportDeclaration) || (globalSites.get(rel(sf.fileName))?.length ?? 0) > 0) return o
  const named = new Map<number, number[]>()
  shape.chunks.forEach((c, i) => { for (const n of c.names) named.set(n, [...(named.get(n) ?? []), i]) })
  // `declare global` is the top-level declaration named `global`.
  const queue = [...shape.restTokens, ...(vocab.has('global') ? [vocab.get('global')!] : [])], demanded = new Set(queue), taken = new Set<number>()
  while (queue.length) for (const i of named.get(queue.pop()!) ?? []) if (!taken.has(i)) { taken.add(i); for (const t of shape.chunks[i]!.tokens) if (!demanded.has(t)) { demanded.add(t); queue.push(t) } }
  const h = createHash('sha256').update(shape.rest)
  for (const i of [...taken].sort((a, b) => a - b)) h.update(`\0${shape.chunks[i]!.hash}`)
  return h.digest('hex')
}

/**
 * The function bodies of a file that no other file can observe, left out of its outline (#31, A16): a constructor's, unless the class
 * has a property whose type the constructor could infer; a setter's; and any other's whose return type is written. A body that holds a
 * node a pass over every file reads or types (globalSites) or an `import()` stays. JavaScript, whose types bodies declare, stays whole
 * (undefined). Another file's facts read this file through its declarations and their types, and local ids name no position, so they
 * depend on no more.
 */
function cutsOf(sf: TS.SourceFile): Array<[number, number]> | undefined {
  if (!/\.(ts|tsx|mts|cts)$/.test(sf.fileName) || sf.isDeclarationFile) return undefined
  const sites = globalSites.get(rel(sf.fileName)) ?? []
  const cut: Array<[number, number]> = []
  const visit = (n: TS.Node): void => {
    const body = (ts.isFunctionLike(n) && 'body' in n ? (n as { body?: TS.Node }).body : undefined)
    const hidden = body && ts.isBlock(body) && (ts.isConstructorDeclaration(n)
      ? !n.parent.members.some((m) => ts.isPropertyDeclaration(m) && !m.type && !m.initializer)
      : ts.isSetAccessor(n) || !!(n as TS.SignatureDeclaration).type)
    if (hidden && !sites.some((at) => at >= body.pos && at < body.end) && !/\bimport\s*\(/.test(sf.text.slice(body.pos, body.end))) { cut.push([body.pos, body.end]); return }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return cut
}

/** The text from `from` to `to` with each cut inside it replaced by `{}`; cuts are in order and do not overlap. */
function textOf(text: string, from: number, to: number, cuts: Array<[number, number]>): string {
  let out = '', at = from
  for (const [start, end] of cuts) if (start >= from && end <= to) { out += `${text.slice(at, start)}{}`; at = end }
  return out + text.slice(at, to)
}

const readJson = (file: string): Record<string, any> | undefined => { try { return JSON.parse(ts.sys.readFile(file) ?? '') } catch { return undefined } }

/** Whether a package is installed in node_modules at a directory or any directory above it, as Node resolves it. */
function installed(dir: string, name: string): boolean {
  for (let d = dir; ; d = path.posix.dirname(d)) {
    if (ts.sys.fileExists(path.join(repoRoot, d === '.' ? '' : d, 'node_modules', name, 'package.json'))) return true
    if (d === '.' || d === '/' || d === '') return false
  }
}

/** Every installed package the program read, by name and version, and every declared dependency that is not installed (A2). */
function packageInputs(progress: () => void, read: Iterable<string>): string[] {
  if (!repoRoot) return []
  const out = new Set<string>()
  for (const fileName of read) {
    progress()
    const r = path.relative(workspace, fileName).split(path.sep).join('/')
    const pkg = packageOf(r)
    if (!pkg || r.startsWith('..')) continue
    const dir = r.slice(0, r.lastIndexOf('node_modules/') + 'node_modules/'.length) + pkg
    out.add(`npm:${pkg}/${readJson(path.join(repoRoot, dir, 'package.json'))?.version ?? 'unknown'}`)
  }
  for (const f of files.filter((f) => path.posix.basename(f.path) === 'package.json')) {
    progress()
    const json = readJson(path.join(workspace, f.path))
    const declared = { ...json?.dependencies, ...json?.devDependencies, ...json?.peerDependencies, ...json?.optionalDependencies }
    for (const name of Object.keys(declared)) if (!installed(path.posix.dirname(f.path), name)) out.add(`npm:${name} missing`)
  }
  return [...out].sort()
}

/** The module an imported name comes from, when that import does not resolve. */
function unresolvedImport(id: TS.Identifier): string | undefined {
  const sym = checker.getSymbolAtLocation(id)
  if (!sym || !(sym.flags & ts.SymbolFlags.Alias)) return undefined
  let n: TS.Node | undefined = sym.declarations?.[0]
  while (n && !ts.isImportDeclaration(n)) n = n.parent
  if (!n || !ts.isImportDeclaration(n) || !ts.isStringLiteral(n.moduleSpecifier)) return undefined
  return checker.getSymbolAtLocation(n.moduleSpecifier) ? undefined : n.moduleSpecifier.text
}

/** The bare module and the name a callee takes from it, when its root is an import binding of a module that does not resolve (#1076). */
function missingImport(callee: TS.Expression): { package_specifier: string; imported_name: string } | undefined {
  let root: TS.Expression = callee
  while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root) || ts.isElementAccessExpression(root)) root = root.expression
  const module = ts.isIdentifier(root) ? unresolvedImport(root) : undefined
  if (!ts.isIdentifier(root) || module === undefined || !/^[a-zA-Z@]/.test(module)) return undefined
  const d = checker.getSymbolAtLocation(root)?.declarations?.[0]
  const name = d && ts.isImportSpecifier(d) ? (d.propertyName ?? d.name).text : d && ts.isImportClause(d) ? 'default' : ts.isPropertyAccessExpression(callee) && callee.expression === root ? callee.name.text : '*'
  return { package_specifier: module, imported_name: name }
}

/** An external target named by package and symbol, never by a machine path, so the same tree seals the same facts anywhere. */
function externalRef(sym: TS.Symbol, decl: TS.Declaration): Ref {
  const sf = decl.getSourceFile(), full = checker.getFullyQualifiedName(sym)
  const quoted = /^"([^"]+)"\.(.+)$/.exec(full)
  const named = (module: string, name: string): Ref => ({ external: withDeclarations({ module, name }, sym, decl) })
  if (program!.isSourceFileDefaultLibrary(sf)) return named(path.basename(sf.fileName), quoted && path.isAbsolute(quoted[1]!) ? quoted[2]! : full)
  if (quoted && !path.isAbsolute(quoted[1]!)) return named(quoted[1]!, quoted[2]!)
  return named(packageOf(sf.fileName) ?? path.basename(sf.fileName), quoted ? quoted[2]! : full)
}

const MAX_OVERLOADS = 8, MAX_TEXT = 400
const cut = (text: string) => text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1)}…`
/** The first paragraph of a JSDoc comment on one line, bounded; undefined when there is none. */
const summaryOf = (parts: readonly TS.SymbolDisplayPart[]): string | undefined => {
  const one = ts.displayPartsToString(parts as TS.SymbolDisplayPart[]).split(/\r?\n\s*\r?\n/)[0]!.split(/\s+/).filter(Boolean).join(' ')
  return one ? cut(one) : undefined
}
const declarationMemo = new WeakMap<object, Map<string, { declarations?: Declaration[]; declaration_count?: number }>>()

/**
 * The overload signatures of a library member (printed as a local signature is, #873) and the summary of each one's JSDoc, as the installed
 * library declares them (#910): at most 8 sorted by text, with their count when there are more. A member that is not callable has none. Read once
 * per member and program; a file carries them once, at its first use (carryOnce).
 */
function withDeclarations(external: { module: string; name: string }, sym: TS.Symbol, decl: TS.Declaration): External {
  let memo = declarationMemo.get(checker)
  if (!memo) declarationMemo.set(checker, memo = new Map())
  const key = `${external.module}\n${external.name}`
  let found = memo.get(key)
  if (!found) {
    found = {}
    try {
      // The member as declared, not as the first call site's receiver instantiates it (`Array<string>.map`): the memo would fix that text for every later file.
      const name = sym.flags & ts.SymbolFlags.Transient ? ts.getNameOfDeclaration(decl) : undefined
      const declared = (name && checker.getSymbolAtLocation(name)) || sym
      const type = checker.getTypeOfSymbolAtLocation(declared.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(declared) : declared, decl)
      const all = [...type.getCallSignatures().map((sig) => ({ sig, name: sym.name })), ...type.getConstructSignatures().map((sig) => ({ sig, name: `new ${sym.name}` }))]
        .map(({ sig, name }) => ({ signature: cut(printSignature(name, sig)), doc: summaryOf(sig.getDocumentationComment(checker)) }))
        .sort((a, b) => a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0)
        .filter((d, i, list) => !i || d.signature !== list[i - 1]!.signature)
      if (all.length) found = { declarations: all.slice(0, MAX_OVERLOADS).map((d) => d.doc ? d : { signature: d.signature }), ...(all.length > MAX_OVERLOADS ? { declaration_count: all.length } : {}) }
    } catch { /* a member the checker cannot type has no declarations, not an error */ }
    memo.set(key, found)
  }
  return { ...external, ...found }
}

/** A file's facts stand alone in the cache, so a member's declarations travel once in a file, at its first use, and the repeats name the member only. */
function carryOnce(facts: unknown[]): void {
  const carried = new Set<string>()
  const once = (r: Ref | undefined): Ref | undefined => {
    const e = r && 'external' in r ? r.external : undefined
    if (!e?.declarations || !carried.has(`${e.module}\n${e.name}`) && carried.add(`${e.module}\n${e.name}`)) return r
    return { external: { module: e.module, name: e.name } }
  }
  for (const f of facts as Array<{ source?: Ref; target?: Ref }>) { if (f.source) f.source = once(f.source)!; if (f.target) f.target = once(f.target)! }
}

function isFunctionLike(e: TS.Expression | undefined): boolean {
  return !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e))
}

const hasModifier = (n: TS.Node, kind: TS.SyntaxKind) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === kind)

/** The checker prints `import("<absolute path>")` for a type of another module; the workspace is a staging directory that differs per index, so the path is printed relative to it (#475). */
const printSignature = (name: string, sig: TS.Signature) => `${name}${canonicalSignature(sig)}`.replaceAll(`import("${workspace}${path.sep}`, 'import("')

const typePrinter = ts.createPrinter({ removeComments: true, omitTrailingSemicolon: true } as TS.PrinterOptions)
const printed = (n: TS.Node) => typePrinter.printNode(ts.EmitHint.Unspecified, n, undefined as unknown as TS.SourceFile)
const isNumericLiteral = (n: TS.TypeNode) => ts.isLiteralTypeNode(n) && (ts.isNumericLiteral(n.literal) || (ts.isPrefixUnaryExpression(n.literal) && ts.isNumericLiteral(n.literal.operand)))
/** Numeric literals first (by value), then every other member by text, then null and undefined last, as TypeScript users write them. */
const memberRank = (n: TS.TypeNode) => isNumericLiteral(n) ? 0 : n.kind === ts.SyntaxKind.UndefinedKeyword ? 3 : ts.isLiteralTypeNode(n) && n.literal.kind === ts.SyntaxKind.NullKeyword ? 2 : 1
function compareMembers(a: { node: TS.TypeNode; text: string }, b: { node: TS.TypeNode; text: string }): number {
  const rank = memberRank(a.node) - memberRank(b.node)
  if (rank) return rank
  if (memberRank(a.node) === 0 && Number(a.text) !== Number(b.text)) return Number(a.text) - Number(b.text)
  return a.text < b.text ? -1 : a.text > b.text ? 1 : 0
}

const memberName = (m: TS.TypeElement) => (m.name as { text?: string } | undefined)?.text
const compareNames = (a: TS.TypeElement, b: TS.TypeElement) => { const x = memberName(a) ?? '', y = memberName(b) ?? ''; return x < y ? -1 : x > y ? 1 : 0 }
/** A mapped type's property (TypeScript's internal CheckFlags.Mapped): a type that has one lists it in the order of the key union's literal types. */
const internal = ts as unknown as { getCheckFlags(s: TS.Symbol): number; CheckFlags: { Mapped: number } }
/**
 * The property names, sorted, of each type a signature can print as a type literal whose properties come from a mapped type (the mapped
 * type itself, or a spread of one): their order is the order the checker created the key union's literal types in (#1066).
 */
function mappedKeys(sig: TS.Signature): Set<string> {
  const keys = new Set<string>(), seen = new Set<TS.Type>()
  const visitSignature = (s: TS.Signature) => { for (const p of s.parameters) visit(checker.getTypeOfSymbol(p)); visit(checker.getReturnTypeOfSignature(s)) }
  const visit = (t: TS.Type): void => {
    if (seen.has(t)) return
    seen.add(t)
    t.aliasTypeArguments?.forEach(visit)
    if (t.isUnionOrIntersection()) return t.types.forEach(visit)
    const flags = t.flags & ts.TypeFlags.Object ? (t as TS.ObjectType).objectFlags : 0
    if (flags & ts.ObjectFlags.Reference) checker.getTypeArguments(t as TS.TypeReference).forEach(visit)
    // Classes and interfaces print by name; only anonymous and mapped types print their members.
    if (!(flags & (ts.ObjectFlags.Anonymous | ts.ObjectFlags.Mapped))) return
    const props = checker.getPropertiesOfType(t)
    if (flags & ts.ObjectFlags.Mapped || props.some((p) => internal.getCheckFlags(p) & internal.CheckFlags.Mapped)) keys.add([...new Set(props.map((p) => p.name))].sort().join('\n'))
    for (const p of props) visit(checker.getTypeOfSymbol(p))
    for (const s of [...t.getCallSignatures(), ...t.getConstructSignatures()]) visitSignature(s)
    for (const i of checker.getIndexInfosOfType(t)) visit(i.type)
  }
  visitSignature(sig)
  return keys
}

/** TypeScript's default truncation length (defaultMaximumTruncationLength), applied here to the canonical text. */
const TRUNCATE_AT = 160

/**
 * The checker prints union and intersection members in the order their types were created over the whole program, so an unchanged file's
 * signature changed when another file did (#687). Members are printed in a fixed order instead (memberRank, then value or text),
 * nested types first, so the order is canonical at every level. A mapped type's properties come in its key union's order, so they are
 * sorted by name; and the checker truncates in its own order, so the signature is built whole (up to TypeScript's no-truncation limit)
 * and truncated after sorting, as the checker would at 160 characters (#1066).
 */
function canonicalSignature(sig: TS.Signature): string {
  // The flags signatureToString passes: IgnoreErrors and WriteTypeParametersInQualifiedName. The 7th argument is maximumLength.
  const build = checker.signatureToSignatureDeclaration as (...a: unknown[]) => TS.SignatureDeclaration | undefined
  const decl = build(sig, ts.SyntaxKind.CallSignature, undefined, 70221824 | 512, undefined, undefined, 1e6)
  if (!decl) return checker.signatureToString(sig)
  const mapped = mappedKeys(sig)
  const [canonical] = ts.transform(decl, [(context) => {
    const visit = (node: TS.Node): TS.Node => {
      const n = ts.visitEachChild(node, visit, context)
      if (ts.isTypeLiteralNode(n)) {
        if (!mapped.has([...new Set(n.members.map(memberName).filter((m) => m !== undefined))].sort().join('\n'))) return n
        // Index and call signatures, which have no name, stay first in their order.
        return context.factory.updateTypeLiteralNode(n, context.factory.createNodeArray([...n.members].sort(compareNames)))
      }
      if (!ts.isUnionTypeNode(n) && !ts.isIntersectionTypeNode(n)) return n
      const types = context.factory.createNodeArray(n.types.map((t) => ({ node: t, text: printed(t) })).sort(compareMembers).map((m) => m.node))
      return ts.isUnionTypeNode(n) ? context.factory.updateUnionTypeNode(n, types) : context.factory.updateIntersectionTypeNode(n, types)
    }
    return (root) => visit(root) as TS.SignatureDeclaration
  }, (context) => {
    const f = context.factory
    let length = 0
    // Past TRUNCATE_AT characters a type literal prints `{ ...; }` and a long member list its first members, `... n more ...` and its last.
    const cut = (node: TS.Node): TS.Node => {
      if (ts.isTypeLiteralNode(node) && length > TRUNCATE_AT) return f.createTypeLiteralNode([f.createPropertySignature(undefined, '...', undefined, undefined)])
      const list: readonly TS.Node[] | undefined = ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node) ? node.types : ts.isTypeLiteralNode(node) ? node.members : undefined
      if (!list) {
        if (!ts.forEachChild(node, () => true)) length += ((node as { text?: string }).text ?? ts.tokenToString(node.kind) ?? '').length + 2
        return ts.visitEachChild(node, cut, context)
      }
      const kept: TS.Node[] = []
      for (let i = 0; i < list.length; i++) {
        if (length > TRUNCATE_AT && i + 2 < list.length - 1) {
          const more = `... ${list.length - i - 1} more ...`
          kept.push(ts.isTypeLiteralNode(node) ? f.createPropertySignature(undefined, more, undefined, undefined) : f.createTypeReferenceNode(more), cut(list.at(-1)!))
          break
        }
        kept.push(cut(list[i]!))
      }
      return ts.isTypeLiteralNode(node) ? f.updateTypeLiteralNode(node, f.createNodeArray(kept as TS.TypeElement[]))
        : ts.isUnionTypeNode(node) ? f.updateUnionTypeNode(node, f.createNodeArray(kept as TS.TypeNode[])) : f.updateIntersectionTypeNode(node as TS.IntersectionTypeNode, f.createNodeArray(kept as TS.TypeNode[]))
    }
    return (root) => cut(root) as TS.SignatureDeclaration
  }]).transformed
  // The single-line writer signatureToString uses prints each line break as one space.
  return printed(canonical!).replace(/\n\s*/g, ' ').replace(/;$/, '')
}

function signatureOf(name: string, node: TS.SignatureDeclaration | undefined): string | null {
  if (!node) return null
  const sig = checker.getSignatureFromDeclaration(node)
  return sig ? printSignature(name, sig) : null
}

/**
 * What indexDeclarations asks the checker, in the order it asks, kept between indexes in the host's store directory (#687). Every other
 * input it reads is the file's syntax and state the index rebuilds, so with the same answers it builds the same declarations; the answers
 * are keyed by everything the checker can read for them (declarationKey). Without a store the checker answers and nothing is kept.
 */
let tape: { answers: unknown[]; at: number; replay: boolean } | undefined
class StoreMismatch extends Error {}
function ask<T>(live: () => T): T {
  if (!tape) return live()
  if (!tape.replay) { const a = live(); tape.answers.push(a ?? null); return a }
  if (tape.at >= tape.answers.length) throw new StoreMismatch('a stored declaration answer is missing')
  return tape.answers[tape.at++] as T
}

/** The directory the host keeps for this adapter and repository between indexes (protocol 1.7); empty when it gives none. */
let storeDir = ''
/**
 * When several processes of this adapter load the same project at once (config `declaration_share`), each works out the declarations
 * of every `parts`-th file from `part` and leaves them, as store entries, in `directory` for the others to replay (#624).
 */
let share: { directory: string; part: number; parts: number } | undefined
const STORE_FILE = 'typescript-declarations.json'
/** Answers are kept for this adapter's own code and this TypeScript: another build of either may ask other questions. */
const storeVersion = () => `${createHash('sha256').update(fs.readFileSync(new URL(import.meta.url))).digest('hex')} ${ts.version}`
/**
 * A file's part of the declaration pass, by its declarationKey: the checker's answers (a), the writes it made to the state later passes
 * read (w, see STATE), and its declarations (o) with the places of the tables it names (t), which claimTables decides on each index.
 */
type StoreEntry = { a: unknown[]; w?: unknown[][]; o?: Array<Record<string, unknown>>; t?: number[] }
/** A warm process's stores as it last read or wrote them, by path, with the file's size, time and inode then: one unchanged since is not read again (#687). */
const storesHeld = new Map<string, { at: string; entries: Map<string, string> }>()
const stampOf = (f: string) => { const s = fs.statSync(f); return `${s.size} ${s.mtimeMs} ${s.ino}` }
const hold = (f: string, at: string, entries: Map<string, string>) => { if (serving) storesHeld.set(f, { at, entries: new Map(entries) }) }
/** The store is its version line, then a `key<TAB>entry` line per file: an entry is parsed only when its file is indexed, and kept as read. */
function readStore(file = STORE_FILE): Map<string, string> {
  const entries = new Map<string, string>()
  try {
    const full = path.join(storeDir, file), at = stampOf(full), held = storesHeld.get(full)
    if (held?.at === at) return new Map(held.entries)
    // Line by line from the bytes: a large repository's store is longer than the longest string this runtime holds (#687).
    const bytes = fs.readFileSync(full)
    let i = bytes.indexOf(10)
    if (JSON.parse(bytes.toString('utf8', 0, i < 0 ? bytes.length : i))?.version === storeVersion()) {
      while (i >= 0) {
        const next = bytes.indexOf(10, i + 1), line = bytes.toString('utf8', i + 1, next < 0 ? bytes.length : next), tab = line.indexOf('\t')
        if (tab > 0) entries.set(line.slice(0, tab), line.slice(tab + 1))
        i = next
      }
    }
    hold(full, at, entries)
  } catch { /* no store, or not one this adapter wrote: every file is indexed */ }
  return entries
}
const parseEntry = (p: string, raw: string): StoreEntry | undefined => { try { return JSON.parse(raw.replaceAll('\x01', JSON.stringify(noExt(p)).slice(1, -1))) } catch { return undefined } }
/** Written whole and renamed into place, so an index running beside this one reads either store, never a part of one. */
function writeStore(entries: Map<string, string>, file = STORE_FILE): void {
  try {
    fs.mkdirSync(storeDir, { recursive: true })
    const tmp = path.join(storeDir, `${file}.${process.pid}.tmp`)
    // A line at a time: joined, a large repository's store was longer than the longest string this runtime holds, so it was never written (#687).
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeSync(fd, JSON.stringify({ version: storeVersion() }))
      for (const [k, v] of entries) fs.writeSync(fd, `\n${k}\t${v}`)
    } finally { fs.closeSync(fd) }
    const full = path.join(storeDir, file)
    fs.renameSync(tmp, full)
    hold(full, stampOf(full), entries)
  } catch { /* the store only saves time: an index without it reads the checker */ }
}
/**
 * The state indexDeclarations writes that later passes and analysis read, besides symbolsByFile and declaredTables (claimTables). Every
 * key it writes names the file, by its path or its absolute path, so a file's writes are its own; a node is kept by position and found again.
 */
const STATE = [declLocal, declarationKeys, overloadOrdinals, overloadedSymbols, navigationKeys, navigationByFile, constructorOf, resourceLocal, localFunctions, components, refNames, named, routeSites, resolverRoots] as const
const writeOf = (c: (typeof STATE)[number]) => (c instanceof Map ? 'set' : c instanceof Set ? 'add' : 'push')
/** Runs the pass for one file, noting each write to STATE in order; a key holding the file's absolute path is noted from its `|` on. */
function recordWrites(sf: TS.SourceFile, run: () => void): unknown[][] {
  const writes: unknown[][] = [], abs = `${sf.fileName}|`
  const key = (k: unknown) => (typeof k === 'string' && k.startsWith(abs) ? k.slice(abs.length - 1) : k)
  STATE.forEach((c, i) => {
    const write = (c as unknown as Record<string, (...a: unknown[]) => unknown>)[writeOf(c)]!
    Object.defineProperty(c, writeOf(c), { configurable: true, value: Array.isArray(c)
      ? (...nodes: TS.Node[]) => { for (const n of nodes) writes.push([i, n.pos, n.end, n.kind]); return write.apply(c, nodes) }
      : (k: unknown, v?: unknown) => { writes.push(c instanceof Map ? [i, key(k), v] : [i, key(k)]); return write.call(c, k, v) } })
  })
  try { run() } finally { for (const c of STATE) delete (c as unknown as Record<string, unknown>)[writeOf(c)] }
  return writes
}
function replayWrites(sf: TS.SourceFile, writes: unknown[][]): void {
  const key = (k: unknown) => (typeof k === 'string' && k.startsWith('|') ? `${sf.fileName}${k}` : k)
  for (const [i, k, v, kind] of writes) {
    const c = STATE[i as number]!
    if (c instanceof Map) (c as Map<unknown, unknown>).set(key(k), v)
    else if (c instanceof Set) (c as Set<unknown>).add(key(k))
    else (c as TS.Node[]).push(nodeAt(sf, k as number, v as number, kind as number))
  }
}
/** The node of a file at a position, as forEachChild reaches it. */
function nodeAt(sf: TS.SourceFile, pos: number, end: number, kind: number): TS.Node {
  for (let n: TS.Node | undefined = sf; n; n = ts.forEachChild(n, (c) => (c.pos <= pos && end <= c.end ? c : undefined))) if (n.pos === pos && n.end === end && n.kind === kind) return n
  throw new StoreMismatch('a stored node is not in its file')
}
/**
 * The entry kept for a file, without its writes if they hold the workspace's path anywhere but at the start of a key. The file's path
 * less its extension, in most of its ids, is kept as \x01, which JSON text never holds, so parseEntry gives back the same text.
 */
function storeEntry(p: string, answers: unknown[], writes: unknown[][], made: { out: Array<Record<string, unknown>>; tables: number[] }): string {
  const json = JSON.stringify({ a: answers, w: writes, o: made.out, t: made.tables })
  return json.includes(JSON.stringify(workspace).slice(1, -1)) ? JSON.stringify({ a: answers }) : json.replaceAll(JSON.stringify(noExt(p)).slice(1, -1), '\x01')
}
const programDigests = new Map<Project, string>(), textDigests = new WeakMap<TS.SourceFile, string>()
/** A program's options and the text of every file it reads outside the workspace (libraries, installed packages), by absolute path. */
function programDigest(project: Project): string {
  let d = programDigests.get(project)
  if (d === undefined) {
    const h = createHash('sha256').update(optionsKey(project.program.getCompilerOptions()))
    for (const sf of project.program.getSourceFiles()) {
      if (inWorkspace(sf.fileName)) continue
      const t = textDigests.get(sf) ?? createHash('sha256').update(sf.text).digest('hex')
      textDigests.set(sf, t)
      h.update(`\0${sf.fileName}\0${t}`)
    }
    programDigests.set(project, d = h.digest('hex'))
  }
  return d
}
/**
 * Everything the checker can read to answer indexDeclarations for a file: its own text, what it can read of the files it imports and of
 * those every file sees (closureParts, as its unit key reads them), whether its program holds Pulumi or Prisma, and its program's options
 * and files outside the workspace. Signatures print independently of what was checked before (#873), so this is all they depend on.
 * With the Prisma models, which name the tables the pass reads, it is all the pass's writes depend on, besides which tables are claimed.
 */
function declarationKey(p: string, text: string, project: Project, units: { global: string; parts?: Map<string, string> }): string {
  const part = units.parts?.get(p) ?? `outline:${outlineDigest}`
  return createHash('sha256').update(JSON.stringify([p, text, sfcs.get(path.join(workspace, p))?.text ?? null, units.global, part, has('pulumi'), has('prisma'), programDigest(project), [...prismaTables]])).digest('hex')
}

function indexDeclarations(sf: TS.SourceFile): { out: Array<Record<string, unknown>>; tables: number[] } {
  // The tables the file names, by their place in out: claimTables keeps those no earlier file declared.
  const p = rel(sf.fileName), base = noExt(p), out: Array<Record<string, unknown>> = [], tables: number[] = []
  const qualifiedNames = new Map<TS.Node, string>()
  const callableNames = new Map<TS.Node, string>()
  const add = (node: TS.Node, kind: string, name: string, qualified: string, signature: string | null, options: { start?: number; end?: number; signatures?: readonly TS.Node[] } = {}) => {
    const r = range(sf, options.start ?? node.getStart(sf), options.end ?? node.end)
    const local = unique(`${p}#${kind}#${qualified}`)
    declLocal.set(keyOf(node), local)
    qualifiedNames.set(node, qualified)
    declarationKeys.set(local, `${p}#${qualified}#${kind}`)
    if (kind === 'function' || kind === 'constructor' || kind === 'method') callableNames.set(node, qualified)
    const detail = options.signatures && registerSignatures(local, options.signatures)
    out.push({ local_id: local, path: p, kind, name, qualified_name: qualified, range: r, signature, ...(detail ? { detail } : {}) })
    if (REFERABLE.test(kind)) refNames.add(name)
    return local
  }
  function registerSignatures(local: string, group: readonly TS.Node[]) {
    for (const node of group) declLocal.set(keyOf(node), local)
    if (group.length < 2) return
    const overloads: Range[] = []
    for (const node of group) {
      if (!(ts.isMethodSignature(node) || ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isConstructorDeclaration(node)) || ('body' in node && node.body)) continue
      const name = ts.isConstructorDeclaration(node) ? node.getChildren(sf).find(n => n.kind === ts.SyntaxKind.ConstructorKeyword) : node.name
      if (!name) continue
      overloadOrdinals.set(keyOf(node), overloads.length)
      overloads.push(range(sf, name.getStart(sf), name.end))
    }
    if (overloads.length) {
      overloadedSymbols.add(local)
      return { overloads }
    }
  }
  /**
   * One method symbol per member name, static and instance apart: the implementation, else the first declaration, so an abstract
   * member, an overload set, a get/set accessor pair and an interface member each have one; every overload or accessor resolves to it.
   * Members are methods, method signatures, get and set accessors, and properties holding a function (by initializer, or by type when there is none), of a class, an interface, or the
   * object literal a typed module-level constant holds. Any other property of a class or an interface, a constructor's parameter
   * properties included, is a `property` symbol.
   */
  const members = (list: readonly (TS.ClassElement | TS.TypeElement | TS.ObjectLiteralElementLike)[], owner: string) => {
    const byName = new Map<string | object, Array<{ node: TS.Node; name: string; signature: () => string | null }>>()
    // The checker's symbols, as the store keeps them: the n-th distinct symbol of this list, one object each.
    const symbols: Array<TS.Symbol | undefined> = [], same: object[] = []
    for (const m of list) {
      const name = m.name?.getText(sf)
      const typed = ts.isPropertySignature(m) || (ts.isPropertyDeclaration(m) && !m.initializer)
      let callable: TS.Signature | undefined
      const isCallable = typed && m.name && ask(() => !!(callable = checker.getNonNullableType(checker.getTypeAtLocation(m.name!)).getCallSignatures()[0]))
      const signature = ts.isMethodDeclaration(m) || ts.isMethodSignature(m) || ts.isAccessor(m) ? () => ask(() => signatureOf(name!, m))
        : (ts.isPropertyDeclaration(m) || ts.isPropertyAssignment(m)) && isFunctionLike(m.initializer) ? () => ask(() => signatureOf(name!, m.initializer as TS.ArrowFunction))
          : isCallable ? () => ask(() => printSignature(name!, callable!)) : undefined
      // A type literal may spell overloads differently, e.g. receive() and ["receive"]().
      const at = ts.isMethodSignature(m) && ts.isTypeLiteralNode(m.parent) ? ask(() => { const s = checker.getSymbolAtLocation(m.name); return s ? (symbols.includes(s) ? symbols.indexOf(s) : symbols.push(s) - 1) : -1 }) : -1
      const aliasMember = at >= 0 ? (same[at] ??= {}) : undefined
      const key = aliasMember ?? `${hasModifier(m, ts.SyntaxKind.StaticKeyword) ? 'static ' : ''}${name}`
      if (name && signature) byName.set(key, [...(byName.get(key) ?? []), { node: m, name, signature }])
      // A class or interface property holding no function is a property symbol, so its reads and writes have a target.
      else if (name && (ts.isPropertyDeclaration(m) || ts.isPropertySignature(m))) add(m, 'property', name, `${owner}.${name}`, null)
      if (ts.isConstructorDeclaration(m)) for (const p of m.parameters) if (ts.isParameterPropertyDeclaration(p, m) && ts.isIdentifier(p.name)) add(p, 'property', p.name.text, `${owner}.${p.name.text}`, null)
    }
    for (const decls of byName.values()) {
      const main = decls.find((d) => !ts.isMethodDeclaration(d.node) || d.node.body) ?? decls[0]!
      add(main.node, 'method', main.name, `${owner}.${main.name}`, main.signature(), { signatures: decls.map(d => d.node) })
    }
  }
  const sfc = sfcs.get(sf.fileName), own = sfc?.text ?? sf.text
  if (own.length) {
    const r = range(sf, 0, own.length)
    const endLine = own.endsWith('\n') ? r.end_line - 1 : r.end_line
    const local = `${p}#module#${base}#0`
    declLocal.set(keyOf(sf), local)
    declarationKeys.set(local, `${p}#${base}#module`)
    // The module is the whole file, its byte order mark included.
    out.push({ local_id: local, path: p, kind: 'module', name: path.posix.basename(p), qualified_name: base, range: { ...r, start_byte: 0, end_line: Math.max(1, endLine) }, signature: null })
    if (sfc) {
      // A component is a class named by its file, spanning it, that owns its scripts' top-level code and its template (FR2281).
      const name = path.posix.basename(base), component = `${p}#class#${base}:${name}`
      declLocal.set(keyOf(sf), component)
      components.add(component)
      refNames.add(name)
      out.push({ local_id: component, path: p, kind: 'class', name, qualified_name: `${base}:${name}`, range: { ...r, start_byte: 0, end_line: Math.max(1, endLine) }, signature: `${sfc.framework} component` })
    }
  }
  const visit = (statements: TS.NodeArray<TS.Statement>, prefix: string) => {
    // Signatures and implementation share a function identity within this statement list.
    const functions = new Map<string, { main: TS.FunctionDeclaration; signatures: TS.FunctionDeclaration[] }>()
    for (const s of statements) {
      if (!ts.isFunctionDeclaration(s) || !s.name) continue
      let group = functions.get(s.name.text)
      if (!group) {
        group = { main: s, signatures: [] }
        functions.set(s.name.text, group)
      }
      if (!s.body) group.signatures.push(s)
      else if (!group.main.body) group.main = s
    }
    for (const s of statements) {
      if (ts.isFunctionDeclaration(s) && s.name) {
        const { main, signatures } = functions.get(s.name.text)!
        if (!s.body && s !== main) continue
        const group = s === main ? (main.body ? [...signatures, main] : signatures) : []
        add(s, 'function', s.name.text, `${base}:${prefix}${s.name.text}`, ask(() => signatureOf(s.name!.text, s)), { signatures: group })
      } else if (ts.isClassDeclaration(s) && s.name) {
        const qualified = `${base}:${prefix}${s.name.text}`
        const cls = add(s, 'class', s.name.text, qualified, null)
        const constructors = s.members.filter(ts.isConstructorDeclaration)
        const main = constructors.find(c => c.body) ?? constructors[0]
        if (main) {
          const local = add(main, 'constructor', 'constructor', `${qualified}.constructor`, ask(() => signatureOf('constructor', main)), { signatures: constructors })
          constructorOf.set(cls, local)
        }
        for (const d of ts.getDecorators(s) ?? []) {
          const decorator = ask(() => importedDecorator(d, 'typeorm')?.name ?? null), orm = decorator === null ? undefined : { name: decorator, call: d.expression as TS.CallExpression }, t = orm?.name === 'Entity' ? entityTable(orm.call, s.name.text) : null
          if (!t) continue
          tables.push(out.push({ local_id: `fw#table#${t.qualified}`, path: p, kind: 'table', name: t.name, qualified_name: t.qualified, range: range(sf, orm!.call.getStart(sf), orm!.call.getEnd()), signature: null }) - 1)
        }
        members(s.members, `${base}:${prefix}${s.name.text}`)
      } else if (ts.isInterfaceDeclaration(s)) {
        add(s, 'interface', s.name.text, `${base}:${prefix}${s.name.text}`, null)
        members(s.members, `${base}:${prefix}${s.name.text}`)
      } else if (ts.isEnumDeclaration(s)) {
        const qualified = `${base}:${prefix}${s.name.text}`
        add(s, 'enum', s.name.text, qualified, null)
        // A member is a `field`, as C# models an enum member.
        for (const m of s.members) if (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) add(m, 'field', m.name.text, `${qualified}.${m.name.text}`, null, { start: m.name.getStart(sf), end: m.end })
      } else if (ts.isTypeAliasDeclaration(s)) {
        const qualified = `${base}:${prefix}${s.name.text}`
        add(s, 'type_alias', s.name.text, qualified, null)
        let type = s.type
        while (ts.isParenthesizedTypeNode(type)) type = type.type
        if (ts.isTypeLiteralNode(type)) members(type.members.filter(ts.isMethodSignature), qualified)
      } else if (ts.isVariableStatement(s)) {
        // A binding pattern's names (renames, nesting and rest included) are variables, each at its own element.
        const patterned = (n: TS.BindingName): void => {
          if (ts.isIdentifier(n)) return
          for (const e of n.elements) {
            if (ts.isOmittedExpression(e)) continue
            if (ts.isIdentifier(e.name)) add(e, 'variable', e.name.text, `${base}:${prefix}${e.name.text}`, null, { start: s.getStart(sf), end: s.end })
            else patterned(e.name)
          }
        }
        for (const d of s.declarationList.declarations) {
          patterned(d.name)
          if (!ts.isIdentifier(d.name)) continue
          const fn = isFunctionLike(d.initializer)
          add(d, fn ? 'function' : 'variable', d.name.text, `${base}:${prefix}${d.name.text}`, fn ? ask(() => signatureOf((d.name as TS.Identifier).text, d.initializer as TS.ArrowFunction)) : null, { start: s.getStart(sf), end: s.end })
          if (d.type && d.initializer && ts.isObjectLiteralExpression(d.initializer) && s.declarationList.flags & ts.NodeFlags.Const) members(d.initializer.properties, `${base}:${prefix}${d.name.text}`)
        }
      } else if (ts.isModuleDeclaration(s) && s.body && ts.isModuleBlock(s.body) && ts.isIdentifier(s.name)) {
        visit(s.body.statements, `${prefix}${s.name.text}.`)
      } else if (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) {
        const renamed = (n: TS.Node): void => {
          if (ts.isImportClause(n) && n.name) refNames.add(n.name.text)
          if ((ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) && n.propertyName) refNames.add(n.name.text)
          ts.forEachChild(n, renamed)
        }
        renamed(s)
      }
    }
  }
  visit(sf.statements, '')
  // The Options API: the functions of `export default { methods: { ... } }`, or of defineComponent's object, are the component's methods.
  const options = sfc && optionsOf(sf)
  const methods = options && stringProp(options, 'methods')?.value
  if (methods && ts.isObjectLiteralExpression(methods)) members(methods.properties, `${base}:${path.posix.basename(base)}`)
  const localCounts = new Map<string, number>()
  const indexLocal = (fn: TS.FunctionDeclaration, name: TS.Identifier) => {
    const scopes: string[] = []
    let nested = false
    for (let parent: TS.Node | undefined = fn.parent; parent; parent = parent.parent) {
      const known = callableNames.get(parent)
      if (known) { scopes.unshift(known); nested = true; break }
      if (ts.isFunctionLike(parent)) {
        nested = true
        // Top-level arrows and function-valued members take the name registered on their holder.
        if (callableNames.has(parent.parent)) continue
        const holder = parent.name ?? (ts.isVariableDeclaration(parent.parent) ? parent.parent.name : undefined)
        if (holder) scopes.unshift(holder.getText(sf))
      }
      if (ts.isSourceFile(parent)) scopes.unshift(`${base}:<anonymous>`)
    }
    if (!nested) return
    const stem = [...scopes, name.text].join('.')
    const occurrence = (localCounts.get(stem) ?? 0) + 1
    localCounts.set(stem, occurrence)
    const qualified = occurrence === 1 ? stem : `${stem}~${occurrence}`
    const declarations = !fn.body && ts.isBlock(fn.parent)
      ? fn.parent.statements.filter((s): s is TS.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name.text)
      : [fn]
    const main = declarations.find(d => d.body) ?? fn
    // A typed outer body may be absent from other files' cache keys. Reading local signature syntax keeps compiler type creation in public declarations independent of that body.
    const signature = sf.text.slice(main.name!.getStart(sf), main.body?.getStart(sf) ?? main.getEnd()).trimEnd()
    const local = add(main, 'function', name.text, qualified, signature, { signatures: declarations })
    localFunctions.add(local)
  }
  const inlineCounts = new Map<string, number>()
  function indexInlineProperty(member: TS.PropertySignature) {
    if (!ts.isIdentifier(member.name) && !ts.isStringLiteral(member.name) && !ts.isNumericLiteral(member.name)) return
    const parts = [member.name.text]
    let scope = base
    for (let child: TS.Node = member, node = child.parent; node; child = node, node = node.parent) {
      if (ts.isFunctionLike(node) && node.type === child) parts.unshift('<return>')
      const known = qualifiedNames.get(node)
      if (known) { scope = known; break }
      // A binding pattern has no stable name: its source text would key the symbol on destructuring order.
      if ((ts.isParameter(node) || ts.isVariableDeclaration(node)) && ts.isIdentifier(node.name)) parts.unshift(node.name.text)
    }
    const stem = [scope, ...parts].join('.')
    const n = (inlineCounts.get(stem) ?? 0) + 1
    inlineCounts.set(stem, n)
    add(member, 'property', member.name.text, n === 1 ? stem : `${stem}~${n}`, null, { start: member.name.getStart(sf), end: member.end })
  }
  const navigation: NavigationDeclaration[] = []
  const navigationCounts = new Map<string, number>()
  function registerNavigation(n: TS.Node) {
    const declared = ts.isPropertySignature(n) || ts.isPropertyDeclaration(n) || ts.isParameter(n) ||
      ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isEnumDeclaration(n) || ts.isTypeAliasDeclaration(n) ||
      ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isMethodSignature(n)
    // Only these kinds navigate; the key is built for them alone, as building it for every node cost a second of each index (#687).
    if (!declared && !ts.isEnumMember(n) && !ts.isIndexSignatureDeclaration(n) && !ts.isImportClause(n) && !ts.isImportSpecifier(n) && !ts.isNamespaceImport(n)) return
    const at = keyOf(n), local = declLocal.get(at)
    const token = (n as TS.NamedDeclaration).name
    let kind: string
    if (ts.isEnumMember(n)) kind = 'enum_member'
    else if (ts.isIndexSignatureDeclaration(n)) kind = 'index_signature'
    else if (ts.isImportClause(n) || ts.isImportSpecifier(n) || ts.isNamespaceImport(n)) kind = 'import_alias'
    else if (local && declared) kind = local.slice(p.length + 1).split('#')[0]!
    else return
    const anchor = ts.isIndexSignatureDeclaration(n) ? n : token
    if (!anchor || (!ts.isIndexSignatureDeclaration(n) && !ts.isIdentifier(anchor) && !ts.isStringLiteralLike(anchor))) return
    const name = ts.isIndexSignatureDeclaration(n) ? n.parameters.map(p => p.getText(sf)).join(', ') : anchor.getText(sf)
    const ordinal = overloadOrdinals.get(at)
    // Repeated implementations share a symbol and have no overload ordinal. Keep each declaration addressable.
    const key = unique(JSON.stringify(local ? [local, ordinal ?? null] : [p, owner(n), kind, name]), navigationCounts)
    navigationKeys.set(at, key)
    navigation.push({ key, kind, name, range: range(sf, anchor.getStart(sf), anchor.end), ...(local ? { symbol: local } : {}) })
  }
  const resources = (n: TS.Node): void => {
    if (ts.isPropertySignature(n) && ts.isTypeLiteralNode(n.parent)) indexInlineProperty(n)
    if (ts.isFunctionDeclaration(n) && n.name && !declLocal.has(keyOf(n))) indexLocal(n, n.name)
    registerNavigation(n)
    const r = ts.isNewExpression(n) && has('pulumi') ? ask(() => pulumiResource(n) ?? null) : undefined
    if (r) {
      const local = unique(`${p}#resource#${r.token}::${r.name}`)
      resourceLocal.set(keyOf(n), local)
      out.push({ local_id: local, path: p, kind: 'resource', name: r.name, qualified_name: `${base}:${r.token}::${r.name}`, range: range(sf, n.getStart(sf), n.getEnd()), signature: `resource "${r.token}"` })
    }
    if (isRouteSite(n)) routeSites.push(n)
    if (ts.isPropertyAssignment(n) && GRAPHQL_ROOTS.has(keyName(n.name, sf)) && ts.isObjectLiteralExpression(n.initializer)) resolverRoots.push(n)
    const accessor = prismaShape(n) && has('prisma') ? ask(() => prismaAccess(n)?.accessor ?? null) : null
    const access = accessor === null ? undefined : { site: (n as TS.CallExpression).expression as TS.PropertyAccessExpression, accessor }, table = access && prismaTables.get(access.accessor)
    if (table) tables.push(out.push({ local_id: `fw#table#${table.qualified}`, path: p, kind: 'table', name: table.name, qualified_name: table.qualified, range: range(sf, access.site.getStart(sf), access.site.getEnd()), signature: null }) - 1)
    ts.forEachChild(n, resources)
  }
  resources(sf)
  navigationByFile.set(p, navigation)
  // A cold index that releases each program claims tables in path order once every program is read; later passes push onto out (#1303).
  if (claimsLater) symbolsByFile.set(p, out)
  else claimTables(p, out, tables)
  return { out, tables }
}

let claimsLater = false
/** A file's declarations, with each table it names that no smaller path has declared, at its first site (A9, A36; #687). */
function claimTables(p: string, out: Array<Record<string, unknown>>, tables: number[]): void {
  const elsewhere = new Set<number>()
  for (const i of tables) {
    const q = out[i]!.qualified_name as string
    if (declaredTables.has(q)) elsewhere.add(i)
    else declaredTables.add(q)
  }
  symbolsByFile.set(p, elsewhere.size ? out.filter((_, i) => !elsewhere.has(i)) : out)
}

const PULUMI_BASES = new Set(['CustomResource', 'ComponentResource'])
/**
 * Whether the program holds @pulumi/pulumi, or any file importing @prisma/client: without them no `new` can be a Pulumi resource and no
 * call a Prisma Client access, so neither is typed. Typing every `new` cost a second of each index of TypeORM (#31), and typing a node
 * inside a body another file cannot observe could change how a later signature prints (union members are ordered by when their types were made).
 */
// By project, not program: a program made again from the one before holds the same files, and a released program's answer is kept (#1303).
const libraries = new Map<Project, { pulumi: boolean; prisma: boolean }>()
function has(library: 'pulumi' | 'prisma'): boolean {
  if (!libraries.has(current!)) {
    const files = program!.getSourceFiles()
    libraries.set(current!, { pulumi: files.some((f) => packageOf(f.fileName) === '@pulumi/pulumi'), prisma: files.some((f) => f.text.includes('PrismaClient')) })
  }
  return libraries.get(current!)![library]
}

/**
 * The nodes of a file that indexDeclarations types where the program holds a library, found or not (typing one can change how later
 * signatures print), and GraphQL resolver roots: what globalSites holds before routes are read. Syntax only, so outlines can be read first.
 */
function syntacticSites(sf: TS.SourceFile): number[] {
  const sites: number[] = [], pulumi = has('pulumi'), prisma = has('prisma')
  if (!pulumi && !prisma && !GRAPHQL_KEY.test(sf.text)) return sites
  const visit = (n: TS.Node): void => {
    if ((ts.isPropertyAssignment(n) && GRAPHQL_ROOTS.has(keyName(n.name, sf))) || (ts.isNewExpression(n) && pulumi) || (prismaShape(n) && prisma)) sites.push(n.pos)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return sites
}
/** A Pulumi resource: a class deriving from @pulumi/pulumi's CustomResource or ComponentResource, named as its URN names it, type then name. */
function pulumiResource(n: TS.NewExpression): { token: string; name: string } | undefined {
  if (!has('pulumi')) return undefined
  const derives = (t: TS.Type): boolean => {
    const target = (t as TS.TypeReference).target ?? t
    const sym = target.getSymbol(), decl = sym?.declarations?.[0]
    if (sym && decl && PULUMI_BASES.has(sym.name) && packageOf(decl.getSourceFile().fileName) === '@pulumi/pulumi') return true
    return target.isClassOrInterface() && checker.getBaseTypes(target).some(derives)
  }
  const type = checker.getTypeAtLocation(n), cls = ((type as TS.TypeReference).target ?? type).getSymbol(), decl = cls?.declarations?.[0]
  const first = n.arguments?.[0]
  if (!cls || !decl || !first || !derives(type)) return undefined
  const ref = inWorkspace(decl.getSourceFile().fileName) ? undefined : externalRef(cls, decl as TS.Declaration)
  const token = ref && 'external' in ref ? `${ref.external.module.replace(/^@pulumi\//, '')}.${ref.external.name}` : cls.name
  const name = ts.isStringLiteralLike(first) ? first.text : ts.isTemplateExpression(first) ? first.getText().slice(1, -1) : first.getText()
  return { token, name }
}

/** The resource a name holds, when it is declared with the `new` expression that constructs one. */
function resourceOf(id: TS.Identifier): string | undefined {
  let sym = checker.getSymbolAtLocation(id)
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
  const decl = sym?.valueDeclaration
  return decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isNewExpression(decl.initializer) ? resourceLocal.get(keyOf(decl.initializer)) : undefined
}

/** A resource references each resource whose outputs its arguments read, and depends on each its `dependsOn` option names. */
function resourceFacts(n: TS.NewExpression, source: string, p: string, sf: TS.SourceFile): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const walk = (node: TS.Node, type: 'references' | 'depends_on') => {
    const target = ts.isIdentifier(node) ? resourceOf(node) : undefined
    if (target && target !== source) {
      // The site is the output read, such as `logs.arn`, short of a method called on it.
      let site: TS.Node = node
      while (ts.isPropertyAccessExpression(site.parent) && site.parent.expression === site && !(ts.isCallExpression(site.parent.parent) && site.parent.parent.expression === site.parent)) site = site.parent
      out.push({ type, origin: 'framework_adapter', source: { symbol: source }, site: { path: p, range: range(sf, site.getStart(sf), site.getEnd()) }, resolution: 'resolved', target: { symbol: target } })
    }
    ts.forEachChild(node, (c) => walk(c, type))
  }
  const [, args, opts] = n.arguments ?? []
  if (args) walk(args, 'references')
  if (opts && ts.isObjectLiteralExpression(opts)) {
    for (const prop of opts.properties) if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === 'dependsOn') walk(prop.initializer, 'depends_on')
  }
  return out
}

/**
 * The module and export a callee names, by its import's specifier text, so the package need not be installed: `f` from a named import
 * (its exported name), a default import (`default`), and `ns.f` through a namespace or default import.
 */
// shortcut: a name re-exported through a local module is not followed; resolve the alias when a repository does that.
function importedCallee(callee: TS.Expression): { module: string; name: string } | undefined {
  const root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee
  // CommonJS (#953): `require('m')()`, `require('m').f()`, `const m = require('m')` then `m()` or `m.f()`, `const { f } = require('m')` then `f()`.
  const required = (e: TS.Expression | undefined) => (e && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'require' && e.arguments.length === 1 && ts.isStringLiteralLike(e.arguments[0]!) ? e.arguments[0].text : undefined)
  const direct = required(root)
  if (direct !== undefined) return { module: direct, name: root === callee ? 'default' : (callee as TS.PropertyAccessExpression).name.text }
  const decl = ts.isIdentifier(root) ? checker.getSymbolAtLocation(root)?.declarations?.[0] : undefined
  if (!decl) return undefined
  const cjs = ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) ? required(decl.initializer) : ts.isBindingElement(decl) && ts.isIdentifier(decl.name) && ts.isObjectBindingPattern(decl.parent) && !decl.dotDotDotToken ? required(decl.parent.parent.initializer) : undefined
  if (cjs !== undefined) {
    const bound = ts.isBindingElement(decl) ? (decl.propertyName && ts.isIdentifier(decl.propertyName) ? decl.propertyName.text : ts.isIdentifier(decl.name) && !decl.propertyName ? decl.name.text : undefined) : 'default'
    const name = root === callee ? bound : bound === 'default' ? (callee as TS.PropertyAccessExpression).name.text : undefined
    return name ? { module: cjs, name } : undefined
  }
  const imported = ts.isImportSpecifier(decl) ? (decl.propertyName ?? decl.name).text : ts.isImportClause(decl) ? 'default' : undefined
  const name = root === callee ? imported : ts.isNamespaceImport(decl) || imported === 'default' ? (callee as TS.PropertyAccessExpression).name.text : undefined
  let imp: TS.Node = decl
  while (!ts.isImportDeclaration(imp) && imp.parent) imp = imp.parent
  return name && ts.isImportDeclaration(imp) && ts.isStringLiteral(imp.moduleSpecifier) ? { module: imp.moduleSpecifier.text, name } : undefined
}

/** A decorator call whose callee a module exports, such as TypeORM's `@Entity()` or NestJS's `@Get()`. */
function importedDecorator(d: TS.Decorator, module: string): { name: string; call: TS.CallExpression } | undefined {
  const call = d.expression
  const callee = ts.isCallExpression(call) ? importedCallee(call.expression) : undefined
  return callee?.module === module ? { name: callee.name, call: call as TS.CallExpression } : undefined
}

/** TypeORM's default naming strategy for a table the decorator does not name: the class name in snake case. */
const snakeCase = (s: string) => s.replace(/([A-Z])([A-Z])([a-z])/g, '$1_$2$3').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()

/** The table `@Entity(name?, options?)` maps to, from a string name or the options' `name` and `schema`; null when either is not a string literal. */
function entityTable(call: TS.CallExpression, className: string): { qualified: string; name: string; inferred: boolean } | null {
  const [first, second] = call.arguments
  const options = [first, second].find((a): a is TS.ObjectLiteralExpression => !!a && ts.isObjectLiteralExpression(a))
  const option = (key: string) => options?.properties.find((x): x is TS.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText() === key)?.initializer
  const literal = (e: TS.Expression) => (ts.isStringLiteralLike(e) ? e.text : undefined)
  const nameExpr = first && first !== options ? first : option('name'), schemaExpr = option('schema')
  const name = nameExpr ? literal(nameExpr) : snakeCase(className), schema = schemaExpr && literal(schemaExpr)
  if (name === undefined || (schemaExpr && schema === undefined)) return null
  return { qualified: schema ? `${schema}.${name}` : name, name, inferred: !nameExpr }
}

/** TypeORM (A9): `@Entity` maps its class to a table; `@ChildEntity` inherits its parent, whose table it shares (single-table inheritance). */
function typeormFacts(cls: TS.ClassDeclaration, p: string, sf: TS.SourceFile): Array<Record<string, unknown>> {
  const local = declLocal.get(keyOf(cls))
  if (!local || !cls.name) return []
  return (ts.getDecorators(cls) ?? []).flatMap((d): Array<Record<string, unknown>> => {
    const orm = importedDecorator(d, 'typeorm')
    if (!orm) return []
    const fact = { origin: 'framework_adapter', source: { symbol: local }, site: { path: p, range: range(sf, orm.call.getStart(sf), orm.call.getEnd()) } }
    if (orm.name === 'Entity') {
      const t = entityTable(orm.call, cls.name!.text)
      if (!t) return [{ type: 'maps_to', ...fact, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'Entity', why: 'the table name is not a string literal' } }]
      const inferred = t.inferred ? { inferred: "TypeORM's default naming strategy snake-cases the class name; a DataSource may install another naming strategy" } : {}
      return [{ type: 'maps_to', ...fact, resolution: 'resolved', target: { symbol: `fw#table#${t.qualified}` }, detail: { rule: 'Entity', ...inferred } }]
    }
    const parent = orm.name === 'ChildEntity' ? cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0] : undefined
    return parent ? [{ type: 'inherits', ...fact, ...resolveCall(parent.expression), detail: { rule: 'ChildEntity' } }] : []
  })
}

type Heritable = TS.ClassDeclaration | TS.InterfaceDeclaration
/** The class and interface declarations a heritage clause or type annotation names: several when declarations merge. */
const heritable = (name: TS.Node) => (aliased(checker.getSymbolAtLocation(name))?.declarations ?? []).filter((s): s is Heritable => ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s))
/** Every class and interface a class or interface extends or implements, through any chain of clauses. */
function supertypes(d: Heritable, out = new Set<Heritable>()): Set<Heritable> {
  for (const t of (d.heritageClauses ?? []).flatMap((h) => h.types)) {
    for (const s of heritable(t.expression)) if (!out.has(s)) { out.add(s); supertypes(s, out) }
  }
  return out
}

/**
 * A class `implements` each interface its implements clause names and `inherits` the class it extends, and an interface `inherits`
 * each interface it extends, each cited at the clause: one row per declaration named, so a merged interface gives one per declaration;
 * a type alias, a package's type or a name that does not bind resolves as a call would.
 */
function heritageFacts(d: Heritable, p: string, sf: TS.SourceFile): Array<Record<string, unknown>> {
  const source = declLocal.get(keyOf(d))
  if (!source) return []
  const out: Array<Record<string, unknown>> = []
  const site = (t: TS.Node) => ({ path: p, range: range(sf, t.getStart(sf), t.getEnd()) })
  for (const h of d.heritageClauses ?? []) {
    const type = ts.isClassDeclaration(d) && h.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'inherits'
    for (const t of h.types) {
      const targets = new Set(heritable(t.expression).map((s) => declLocal.get(keyOf(s))).filter((l): l is string => !!l))
      // A supertype that does not bind keeps the name it is written with, which the gRPC server rule reads (FR403).
      if (!targets.size) { const r = resolveCall(t.expression); out.push({ type, origin: 'semantic_resolver', source: { symbol: source }, site: site(t), ...r, ...(r.resolution === 'unresolved' ? { detail: { name: t.expression.getText(sf) } } : {}) }) }
      for (const target of targets) out.push({ type, origin: 'semantic_resolver', source: { symbol: source }, site: site(t), resolution: 'resolved', target: { symbol: target } })
    }
  }
  return ts.isClassDeclaration(d) && d.heritageClauses ? [...out, ...dispatchFacts(d.members, supertypes(d), p, sf)] : out
}

/**
 * A concrete member `implements` or `overrides` each member of its name that a class or interface above it declares, at any
 * distance, so a call through any of them may dispatch to it. An abstract member links nothing, so it is never a dispatch target, and a
 * static member neither links nor is linked: a call names its class, so it does not dispatch.
 */
// shortcut: a member inherited from a class that does not itself implement the interface is not linked to it; link it when a repository relies on that.
function dispatchFacts(list: readonly (TS.ClassElement | TS.ObjectLiteralElementLike)[], above: Set<Heritable>, p: string, sf: TS.SourceFile): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [], done = new Set<string>()
  for (const m of list) {
    const member = declLocal.get(keyOf(m))
    if (!member || !m.name || (ts.isMethodDeclaration(m) && !m.body) || hasModifier(m, ts.SyntaxKind.AbstractKeyword) || hasModifier(m, ts.SyntaxKind.StaticKeyword) || done.has(member)) continue
    done.add(member) // a get/set pair is one member: link it once, at its first accessor
    const name = m.name.getText(sf), linked = new Set<string>()
    for (const s of above) {
      for (const x of s.members as TS.NodeArray<TS.ClassElement | TS.TypeElement>) {
        const target = x.name?.getText() === name && !hasModifier(x, ts.SyntaxKind.StaticKeyword) ? declLocal.get(keyOf(x)) : undefined
        if (!target || linked.has(target)) continue
        linked.add(target)
        out.push({ type: ts.isInterfaceDeclaration(s) ? 'implements' : 'overrides', origin: 'semantic_resolver', source: { symbol: member }, site: { path: p, range: range(sf, m.name.getStart(sf), m.name.getEnd()) }, resolution: 'resolved', target: { symbol: target } })
      }
    }
  }
  return out
}

/**
 * Module-federation `shared` entries written as object literals (FR10770 to FR10776): the argument of `new ModuleFederationPlugin({...})`
 * and the default export or `module.exports` of a `module-federation.config.(ts|js|mjs|cjs)`. A `defines_config` fact per shared
 * dependency with its `singleton`, `eager` and `import` as written; a spread, identifier, call, computed key or shorthand is `unread`, never a guess.
 */
function federationFacts(sf: TS.SourceFile, p: string): { rows: Array<Record<string, unknown>>; unread: string[]; considered: boolean } {
  const rows: Array<Record<string, unknown>> = [], unread: string[] = []
  const isConfig = /(^|\/)module-federation\.config\.(ts|js|mjs|cjs)$/.test(p)
  if (!isConfig && !sf.text.includes('ModuleFederationPlugin')) return { rows, unread, considered: false }
  const row = (n: TS.Node, name: string, detail: Record<string, string>) => rows.push({ type: 'defines_config', origin: 'configuration_adapter', source: { file: p }, site: { path: p, range: range(sf, n.getStart(sf), n.getEnd()) }, resolution: 'resolved_external', target: { external: { module: 'module-federation', name } }, detail: { form: 'module_federation_shared', ...detail } })
  const bare = (e: TS.Expression): TS.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) ? bare(e.expression) : e)
  const keyOf = (n: TS.PropertyName) => ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : undefined
  const entry = (prop: TS.ObjectLiteralElementLike) => {
    const name = ts.isPropertyAssignment(prop) ? keyOf(prop.name) : undefined
    if (name === undefined || !ts.isPropertyAssignment(prop)) { unread.push('a shared entry is a spread, shorthand, method or computed key'); return }
    const v = bare(prop.initializer), detail: Record<string, string> = {}
    if (ts.isObjectLiteralExpression(v)) {
      for (const s of v.properties) {
        const k = ts.isPropertyAssignment(s) ? keyOf(s.name) : undefined
        if (k === undefined || !ts.isPropertyAssignment(s)) { unread.push(`shared.${name} has a spread, shorthand or computed setting`); continue }
        if (!['singleton', 'eager', 'import'].includes(k)) continue
        const x = bare(s.initializer)
        if (ts.isStringLiteralLike(x)) detail[k] = x.text
        else if (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword || ts.isNumericLiteral(x) || x.kind === ts.SyntaxKind.NullKeyword) detail[k] = x.getText(sf)
        else unread.push(`shared.${name}.${k} is not a literal`)
      }
    } else if (!ts.isStringLiteralLike(v)) { unread.push(`shared.${name} is not a literal`); return }
    row(prop, name, detail)
  }
  const shared = (o: TS.ObjectLiteralExpression) => {
    for (const prop of o.properties) {
      if (ts.isSpreadAssignment(prop)) { unread.push('the config spreads another object, which may hold shared'); continue }
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
      if (ts.isShorthandPropertyAssignment(prop) ? prop.name.text === 'shared' : keyOf(prop.name) === 'shared') {
        if (!ts.isPropertyAssignment(prop)) { unread.push('shared is a shorthand property'); continue }
        const v = bare(prop.initializer)
        if (ts.isObjectLiteralExpression(v)) v.properties.forEach(entry)
        else if (ts.isArrayLiteralExpression(v)) {
          for (const it of v.elements) {
            const x = bare(it)
            if (ts.isStringLiteralLike(x)) row(it, x.text, {})
            else if (ts.isObjectLiteralExpression(x)) x.properties.forEach(entry)
            else unread.push('a shared item is not a string or an object literal')
          }
        } else unread.push('shared is not an object or array literal')
      }
    }
  }
  const config = (e: TS.Expression) => { const x = bare(e); if (ts.isObjectLiteralExpression(x)) shared(x); else unread.push('the module-federation config is not an object literal') }
  const aliases = new Set(['ModuleFederationPlugin'])
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text.startsWith('@module-federation/'))
      for (const s of (st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings) ? st.importClause.namedBindings.elements : [])) if ((s.propertyName ?? s.name).text === 'ModuleFederationPlugin') aliases.add(s.name.text)
  }
  const visit = (n: TS.Node) => {
    if (ts.isBindingElement(n) && ts.isIdentifier(n.name) && (n.propertyName ?? n.name).getText(sf) === 'ModuleFederationPlugin') aliases.add(n.name.text)
    if (ts.isNewExpression(n)) {
      const c = bare(n.expression), name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : undefined
      if (name && (ts.isIdentifier(c) ? aliases.has(name) : name === 'ModuleFederationPlugin') && n.arguments?.[0]) config(n.arguments[0])
    }
    ts.forEachChild(n, visit)
  }
  visit(sf) // aliases come from a destructuring that may follow its use in the text, so a second pass would only matter for hoisted code
  if (isConfig) for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && !st.isExportEquals) config(st.expression)
    else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && st.expression.left.getText(sf) === 'module.exports') config(st.expression.right)
  }
  return { rows, unread, considered: true }
}

/** An object literal held by a named module-level constant typed as an interface or class: its members may be dispatched to like a class's. */
function literalFacts(d: TS.VariableDeclaration, p: string, sf: TS.SourceFile): Array<Record<string, unknown>> {
  if (!d.type || !ts.isTypeReferenceNode(d.type) || !d.initializer || !ts.isObjectLiteralExpression(d.initializer) || !declLocal.has(keyOf(d))) return []
  const above = new Set<Heritable>()
  for (const s of heritable(d.type.typeName)) { above.add(s); supertypes(s, above) }
  return dispatchFacts(d.initializer.properties, above, p, sf)
}

/**
 * A symbol's declarations, a synthetic one's (a union's property, an instantiated member) in path and position order: the checker lists
 * those in the order it made the member types, which depends on what it checked before, so a stored or partial index read another (#687).
 */
function declarationsOf(sym: TS.Symbol | undefined): readonly TS.Declaration[] | undefined {
  if (!sym?.declarations || !(sym.flags & ts.SymbolFlags.Transient) || sym.declarations.length < 2) return sym?.declarations
  const at = (d: TS.Node) => rel(d.getSourceFile().fileName)
  return [...sym.declarations].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : a.pos - b.pos))
}

/**
 * The repository function, method or variable a shorthand destructuring binds (`const { escape } = driver` binds `Driver.escape`):
 * the local is that member under its own name, so the language service renames both together.
 */
function boundMember(decl: TS.Node | undefined): string | undefined {
  if (!decl || !ts.isBindingElement(decl) || decl.propertyName || !ts.isIdentifier(decl.name) || !ts.isObjectBindingPattern(decl.parent)) return undefined
  for (const d of declarationsOf(checker.getTypeAtLocation(decl.parent).getProperty(decl.name.text)) ?? []) {
    const local = declLocal.get(keyOf(d))
    if (local && /^(variable|function|method)#/.test(local.slice(rel(d.getSourceFile().fileName).length + 1))) return local
  }
  return undefined
}

/**
 * A use of a repository class, interface, enum or type alias other than its declaration or an import or export specifier, and how
 * it is used: a heritage clause (`implements`, `extends`), `typeof`, a type (annotations, generics, `satisfies`, `as`), `new`, or a value.
 * Also a use of a repository variable, read or assigned, or a function or method used as a value without being called, as a `value` use,
 * or named in a type query, as a `typeof` use; and a read or write of a class or interface property, as a `value` use with its
 * `access`.
 */
function referenceOf(id: TS.Identifier): { target: string; use: string; access?: string } | undefined {
  const p = id.parent
  if (ts.isMetaProperty(p) && p.keywordToken === ts.SyntaxKind.NewKeyword && p.name === id) {
    const decl = checker.getSymbolAtLocation(id)?.valueDeclaration
    const target = decl && declLocal.get(keyOf(decl))
    return target ? { target, use: 'new_target' } : undefined
  }
  // A shorthand destructuring (`const { escape } = driver`) names the member it reads, as a value use of that member.
  if (ts.isBindingElement(p) && p.name === id) {
    const member = refNames.has(id.text) ? boundMember(p) : undefined
    return member ? { target: member, use: 'value' } : undefined
  }
  // A shorthand property's name is also its value, a use of what it names.
  if (!refNames.has(id.text) || ((p as { name?: TS.Node }).name === id && !ts.isPropertyAccessExpression(p) && !ts.isShorthandPropertyAssignment(p))) return undefined
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isExportAssignment(p)) return undefined
  let n: TS.Node = id
  while (ts.isQualifiedName(n.parent) || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) n = n.parent
  const at = n.parent
  // A call is a `calls`, not a reference.
  if (ts.isCallExpression(at) && at.expression === n) return undefined
  const use = ts.isExpressionWithTypeArguments(at) && ts.isHeritageClause(at.parent) ? (at.parent.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'extends')
    : ts.isTypeQueryNode(at) ? 'typeof' : ts.isTypeReferenceNode(at) || ts.isImportTypeNode(at) ? 'type' : ts.isNewExpression(at) && at.expression === n ? 'create' : 'value'
  // A name that is both a value and a type (a constant and the type inferred from it) means the value outside type positions.
  const sym = aliased(ts.isShorthandPropertyAssignment(p) ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(id))
  // A receiver whose value comes from operands of types the checker reduced to the one it made first reads every operand's property, as a
  // union does (#1213).
  // So does a callback parameter typed by a T the checker inferred from a union argument (#1260).
  const operands = ts.isPropertyAccessExpression(p) && p.name === id && sym?.declarations ? operandMembers(p, sym.declarations) ?? inferredMembers(p, sym.declarations) : undefined
  // A union can expose several unrelated properties under one spelling.
  const named = operands ?? sym?.declarations
  if (ts.isPropertyAccessExpression(p) && p.name === id && named && new Set(named).size > 1 &&
      named.some(d => ts.isPropertySignature(d) && ts.isTypeLiteralNode(d.parent))) return undefined
  const member = use === 'value' ? boundMember(sym?.valueDeclaration) : undefined
  if (member) return { target: member, use }
  const decls = use === 'value' || use === 'create' || use === 'typeof' ? [sym?.valueDeclaration] : declarationsOf(sym) ?? []
  const decl = decls.find((d) => !!d && (ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d) || ts.isEnumDeclaration(d) || ts.isTypeAliasDeclaration(d)))
  const target = decl && declLocal.get(keyOf(decl))
  if (target) return { target, use }
  // A function component's JSX tag is a `renders`, not a reference.
  if ((use !== 'value' && use !== 'typeof') || ((ts.isJsxOpeningLikeElement(at) || ts.isJsxClosingElement(at)) && at.tagName === n)) return undefined
  // `const gw = require('./gw')` is an alias of the module, which has no variable declaration: the alias variable is what is used.
  // `const c = require('mongodb').MongoClient` binds a member of the module, which is the same alias.
  const required = (checker.getSymbolAtLocation(id)?.declarations ?? []).filter((d) => {
    if (!ts.isVariableDeclaration(d) || !d.initializer) return false
    let init: TS.Expression = d.initializer
    while (ts.isPropertyAccessExpression(init)) init = init.expression
    return ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'require'
  })
  for (const d of [...(operands ?? declarationsOf(sym) ?? []), ...required]) {
    const local = declLocal.get(keyOf(d))
    const kind = local && /^(variable|function|method|property|field)#/.exec(local.slice(rel(d.getSourceFile().fileName).length + 1))?.[1]
    // A property is used through `x.name`; a parameter property's bare name in its constructor is the parameter.
    if (kind === 'field') return ts.isPropertyAccessExpression(p) && p.name === id ? { target: local!, use } : undefined
    if (kind === 'property') return ts.isPropertyAccessExpression(p) && p.name === id ? { target: local!, use, access: written(n) ? 'write' : 'read' } : undefined
    if (kind) return { target: local!, use }
  }
  return undefined
}

/** Compiler definitions that need a token-to-declaration link independent of graph traversal. */
function navigationTarget(id: TS.Identifier): TS.Declaration | undefined {
  const parent = id.parent
  const only = (declarations: readonly TS.Declaration[] | undefined) =>
    declarations?.length && declarations.every(d => d === declarations[0]) ? declarations[0] : undefined
  if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent) &&
      !parent.dotDotDotToken && (parent.propertyName ?? parent.name) === id) {
    return only(checker.getTypeAtLocation(parent.parent).getProperty(id.text)?.declarations)
  }
  if (ts.isExportSpecifier(parent) && !parent.parent.parent.moduleSpecifier) {
    return only(aliased(checker.getExportSpecifierLocalTargetSymbol(parent))?.declarations)
  }
  if ((ts.isMethodSignature(parent) || ts.isMethodDeclaration(parent) || ts.isFunctionDeclaration(parent)) && parent.name === id) {
    if (!overloadOrdinals.has(keyOf(parent))) return
    const group = checker.getSymbolAtLocation(id)?.declarations
    if (!group?.length) return
    const implementations = group.filter(d => (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && d.body)
    const selected = implementations.length ? only(implementations) : group[group.length - 1]
    return selected !== parent ? selected : undefined
  }
  if (ts.isPropertyAssignment(parent) && parent.name === id && ts.isObjectLiteralExpression(parent.parent)) {
    const type = checker.getContextualType(parent.parent)?.getNonNullableType()
    if (type?.isUnion() && !type.getProperty(id.text)) {
      return only(type.types.flatMap(t => t.getProperty(id.text)?.declarations ?? []))
    }
    return
  }
  if ((parent as TS.NamedDeclaration).name === id && !ts.isPropertyAccessExpression(parent)) return
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return
  const symbol = checker.getSymbolAtLocation(id)
  const declaration = only(symbol?.declarations)
  if (!declaration || !symbol) return
  if (ts.isEnumMember(declaration) || ts.isIndexSignatureDeclaration(declaration)) return declaration
  if ((symbol.flags & ts.SymbolFlags.Alias) && (ts.isImportClause(declaration) || ts.isImportSpecifier(declaration) ||
      ts.isNamespaceImport(declaration)) && !aliased(symbol)?.declarations?.length) return declaration
}

/** Whether a `??`, `||` or `?:` initializer has an operand typed by a function type: the union's subtype reduction picks a signature by type id, so by which files the checker read first (#1145). */
function functionTypeOperand(decl: TS.Node): boolean {
  let init = ts.isVariableDeclaration(decl) ? decl.initializer : undefined
  while (init && ts.isParenthesizedExpression(init)) init = init.expression
  const operands = !init ? [] : ts.isConditionalExpression(init) ? [init.whenTrue, init.whenFalse]
    : ts.isBinaryExpression(init) && (init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || init.operatorToken.kind === ts.SyntaxKind.BarBarToken) ? [init.left, init.right] : []
  return operands.some(o => checker.getTypeAtLocation(o).getNonNullableType().getCallSignatures().some(s => !!s.declaration && ts.isFunctionTypeNode(s.declaration)))
}

/** Same-file lexical uses are position data. Keep them out of the searchable symbol and relationship graph. */
function lexicalBindings(sf: TS.SourceFile, file: string) {
  type Binding = TS.VariableDeclaration | TS.ParameterDeclaration | TS.BindingElement | TS.TypeParameterDeclaration
  const binding = (d: TS.Node): d is Binding => ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d) || ts.isTypeParameterDeclaration(d)
  const declarations = new Map<Binding, Range[]>()
  function visit(id: TS.Identifier) {
    const parent = id.parent
    if (binding(parent) && parent.name === id) {
      if (!declarations.has(parent)) declarations.set(parent, [])
      return
    }
    const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === id
      ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(id)
    // Type and value declarations may share a name. A typeof query reads the value.
    const typeDeclarations = symbol && (symbol.flags & ts.SymbolFlags.TypeParameter) && ts.isPartOfTypeNode(id)
      ? symbol.declarations?.filter(ts.isTypeParameterDeclaration) : undefined
    const decl = typeDeclarations?.length === 1 ? typeDeclarations[0] : symbol?.valueDeclaration
    if (!decl || !binding(decl) || !ts.isIdentifier(decl.name) || decl.getSourceFile() !== sf || declLocal.has(keyOf(decl))) return
    // A parameter's call may navigate to a declared signature rather than to the variable holding the callable.
    if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === id) {
      // A union's resolved signature is its first member's by type id, so by which files the checker read first: every member must agree (#1205).
      const type = checker.getTypeAtLocation(id).getNonNullableType()
      const signature = type.isUnion() ? undefined : checker.getResolvedSignature(parent)?.declaration
      const declared = type.isUnion()
        ? type.types.every(t => (ts.isNewExpression(parent) ? t.getConstructSignatures() : t.getCallSignatures()).every(s => !!s.declaration && !ts.isFunctionTypeNode(s.declaration)))
        : !!signature && !ts.isFunctionTypeNode(signature)
      if (declared && !functionTypeOperand(decl)) return
    }
    const uses = declarations.get(decl) ?? []
    uses.push(range(sf, id.getStart(sf), id.end))
    declarations.set(decl, uses)
  }
  function result() {
    const counts = new Map<string, number>()
    const out = []
    for (const [decl, sites] of [...declarations].sort(([a], [b]) => a.pos - b.pos)) {
      if (!ts.isIdentifier(decl.name) || declLocal.has(keyOf(decl))) continue
      let root: TS.Node = decl
      while (ts.isBindingElement(root)) root = root.parent.parent
      const kind = ts.isTypeParameterDeclaration(root) ? 'type_parameter' : ts.isParameter(root) ? 'parameter' : 'variable'
      const scope = declarationKeys.get(owner(decl) ?? '') ?? file
      const base = JSON.stringify([scope, kind, decl.name.text])
      const ordinal = (counts.get(base) ?? 0) + 1
      counts.set(base, ordinal)
      if (sites.length) out.push({ name: decl.name.text, kind, key: `local:${base}:${ordinal}`, declaration: range(sf, decl.name.getStart(sf), decl.name.end), sites })
    }
    return out
  }
  return { visit, result }
}

/** A quoted bracket key is a reference; the callee of an invocation already has its own call site. */
function invoked(expression: TS.Node): boolean {
  while (ts.isNonNullExpression(expression.parent) || ts.isParenthesizedExpression(expression.parent)) expression = expression.parent
  const parent = expression.parent
  if (ts.isTaggedTemplateExpression(parent)) return parent.tag === expression
  return (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === expression
}

function elementProperty(key: TS.StringLiteralLike): string | undefined {
  const element = key.parent
  if (!ts.isElementAccessExpression(element) || element.argumentExpression !== key || invoked(element)) return undefined
  const declarations = checker.getSymbolAtLocation(key)?.declarations
  const first = declarations?.[0]
  if (!first || !ts.isPropertySignature(first) || declarations?.some(d => d !== first)) return undefined
  return declLocal.get(keyOf(first))
}

/** An external use must bind entirely to one default-library symbol, even when its declarations are merged across lib files. */
function libraryReference(node: TS.Identifier | TS.StringLiteralLike): Ref | undefined {
  const parent = node.parent
  const element = ts.isElementAccessExpression(parent) && parent.argumentExpression === node
  if (!ts.isIdentifier(node) && !element) return undefined
  if ((parent as TS.NamedDeclaration).name === node && !ts.isPropertyAccessExpression(parent) && !ts.isShorthandPropertyAssignment(parent)) return undefined
  const expression = element || (ts.isPropertyAccessExpression(parent) && parent.name === node) ? parent : node
  if (invoked(expression)) return undefined
  const symbol = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node)
  const declarations = symbol?.declarations
  if (!symbol || !declarations?.length || !declarations.every(d => program!.isSourceFileDefaultLibrary(d.getSourceFile()))) return undefined
  const roots = checker.getRootSymbols(symbol)
  if (roots.length !== 1) return undefined
  const root = roots[0]!
  const declaration = ts.isPartOfTypeNode(node)
    ? declarations.find(d => ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d) || ts.isClassDeclaration(d)) ?? declarations[0]!
    : symbol.valueDeclaration ?? declarations[0]!
  return externalRef(root, declaration)
}

/** The property written by a typed object literal. Shorthand also keeps its ordinary value reference. */
function contextualProperty(name: TS.PropertyName, literal: TS.ObjectLiteralExpression): string[] {
  if ((!ts.isIdentifier(name) && !ts.isStringLiteral(name)) || !refNames.has(name.text)) return []
  const key = name.text
  const operands = operandContexts(literal)
  if (operands) {
    // Each operand's property, in path and position order, rather than the one member subtype reduction kept by type id (#1205).
    const found = operands.flatMap(t => t.getNonNullableType().getProperty(key)?.declarations ?? [])
      .filter(d => ts.isPropertySignature(d) || ts.isPropertyDeclaration(d))
      .sort(inSourceOrder)
    return [...new Set(found.map(d => declLocal.get(keyOf(d))).filter((t): t is string => !!t))]
  }
  const contextual = checker.getContextualType(literal)?.getNonNullableType()
  const declarations = contextual?.getProperty(key)?.declarations
  // A union or merged declaration can bind the same spelling to several different properties.
  const declaration = declarations?.[0]
  if (!declaration || declarations?.some(d => d !== declaration)) return []
  if (!ts.isPropertySignature(declaration) && !ts.isPropertyDeclaration(declaration)) return []
  const local = declLocal.get(keyOf(declaration))
  return local ? [local] : []
}

const inSourceOrder = (a: TS.Node, b: TS.Node) => (a.getSourceFile().fileName < b.getSourceFile().fileName ? -1 : a.getSourceFile().fileName > b.getSourceFile().fileName ? 1 : a.pos - b.pos)

/** A const local's initializer, unwrapped. */
const constInit = (d: TS.Node | undefined) =>
  d && ts.isVariableDeclaration(d) && d.initializer && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? unwrap(d.initializer) : undefined

/** The initializer of the const local an expression names, else the expression, unwrapped. */
function heldBy(e: TS.Expression): TS.Expression {
  e = unwrap(e)!
  return (ts.isIdentifier(e) && constInit(aliased(checker.getSymbolAtLocation(e))?.valueDeclaration)) || e
}

/** The operands of a `c ? a : b`, `a ?? b` or `a || b`, also one a const local holds, when there are at least two. */
function operandsOf(e: TS.Expression): TS.Expression[] | undefined {
  e = heldBy(e)
  const operands: TS.Expression[] = []
  const collect = (e: TS.Expression): void => {
    while (ts.isParenthesizedExpression(e)) e = e.expression
    if (ts.isConditionalExpression(e)) { collect(e.whenTrue); collect(e.whenFalse) }
    else if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) { collect(e.left); collect(e.right) }
    else operands.push(e)
  }
  collect(e)
  return operands.length > 1 ? operands : undefined
}

/**
 * The parameter type an object literal argument takes from each operand of a `c ? a : b`, `a ?? b` or `a || b` receiver or callee, as in
 * `(c ? a : b).push({ k })` or `const f = a ?? b(); f({ k })`. The receiver's or callee's own type is reduced to the operand types the checker
 * created first, so its contextual type names one operand's declarations in one index and the other's in the next (#1205, #1210).
 */
// shortcut: only a literal that is itself an argument of such a call; a literal nested in another keeps the reduced contextual type. Walk
// out through the enclosing literals if one of those turns up order-dependent.
function operandContexts(literal: TS.ObjectLiteralExpression): TS.Type[] | undefined {
  let arg: TS.Node = literal
  while (ts.isParenthesizedExpression(arg.parent)) arg = arg.parent
  const call = arg.parent
  if (!ts.isCallExpression(call)) return undefined
  const index = call.arguments.indexOf(arg as TS.Expression)
  const method = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : undefined
  const operands = operandsOf(ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : call.expression)
  if (index < 0 || !operands) return undefined
  return operands.flatMap(o => {
    const type = checker.getTypeAtLocation(o).getNonNullableType()
    const callee = method === undefined ? type : (m => m && checker.getTypeOfSymbolAtLocation(m, call).getNonNullableType())(type.getProperty(method))
    return callee ? callee.getCallSignatures().map(s => s.getTypeParameterAtPosition(index)) : []
  })
}

/**
 * Every operand's member `x.m` names when x's value comes from a `?:`, `??` or `||` (operandSources), as `part.layout` after
 * `const part = create(c ? A : B)` or `const { part } = harness()`, or `auth.token` after `const auth = c ? await a() : await b()`: the checker
 * keeps the operand type it created first, so the access named A's member in one index and B's in the next (#1210, #1213). Undefined unless
 * the checker's own pick is among them and they are more than one.
 */
function operandMembers(access: TS.PropertyAccessExpression, picked: readonly TS.Declaration[]): TS.Declaration[] | undefined {
  const operands = operandSources(access.expression)
  const found = new Set(operands.flatMap(o => {
    const type = checker.getTypeAtLocation(o).getNonNullableType(), constructs = type.getConstructSignatures()
    return (constructs.length ? constructs.map(s => s.getReturnType()) : [type]).flatMap(t => t.getProperty(access.name.text)?.declarations ?? [])
  }))
  return found.size > 1 && picked.every(p => found.has(p)) ? [...found].sort(inSourceOrder) : undefined
}

/**
 * Every member `x.m` names when x is an untyped parameter of a callback passed to a generic call, typed by the call's type parameter T, and
 * T is inferred from an argument whose type is a union, as `sumBy(items, (item) => item.total)` with `items: LineA[] | LineB[]`: the checker
 * infers T as the member it made first, so the read named LineA's property in one index and LineB's in the next (#1260). Undefined unless
 * the checker's own pick is among them and they are more than one.
 */
function inferredMembers(access: TS.PropertyAccessExpression, picked: readonly TS.Declaration[]): TS.Declaration[] | undefined {
  const param = ts.isIdentifier(access.expression) ? checker.getSymbolAtLocation(access.expression)?.valueDeclaration : undefined
  if (!param || !ts.isParameter(param) || param.type || !(ts.isArrowFunction(param.parent) || ts.isFunctionExpression(param.parent))) return undefined
  let arg: TS.Node = param.parent
  while (ts.isParenthesizedExpression(arg.parent)) arg = arg.parent
  const call = arg.parent
  if (!ts.isCallExpression(call)) return undefined
  const at = call.arguments.indexOf(arg as TS.Expression)
  const generic = at < 0 ? undefined : (checker.getResolvedSignature(call) as { target?: TS.Signature } | undefined)?.target
  const slot = generic?.getTypeParameterAtPosition(at).getCallSignatures()[0]?.parameters[param.parent.parameters.indexOf(param)]
  const T = slot && checker.getTypeOfSymbol(slot)
  if (!T || !(T.flags & ts.TypeFlags.TypeParameter)) return undefined
  const typeArguments = (x: TS.Type) => (x.flags & ts.TypeFlags.Object && (x as TS.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(x as TS.TypeReference) : [])
  // What each member of a union argument makes T: the member, where the parameter is T, or the type argument in T's place of a generic
  // type the parameter and the member share (an array of either kind counts as one).
  const infer = (from: TS.Type, to: TS.Type): TS.Type[] => {
    if (from.isUnion()) return from.types.flatMap(f => infer(f, to))
    if (to === T) return [from]
    const a = typeArguments(from), b = typeArguments(to)
    const same = (from as TS.TypeReference).target === (to as TS.TypeReference).target || (checker.isArrayType(from) && checker.isArrayType(to))
    return same && a.length === b.length ? b.flatMap((t, i) => infer(a[i]!, t)) : []
  }
  const found = new Set(call.arguments.flatMap((a, i) => (i === at ? [] : infer(checker.getTypeAtLocation(a), generic!.getTypeParameterAtPosition(i))))
    .flatMap(t => t.getNonNullableType().getProperty(access.name.text)?.declarations ?? []))
  return found.size > 1 && picked.every(p => found.has(p)) ? [...found].sort(inSourceOrder) : undefined
}

/**
 * The `?:`, `??` or `||` operands an expression's value comes from, a few steps back: its own or a const local's, through `await`, a call's
 * arguments (a generic call returns what it is given) and a callback argument's returns, and a property read or a destructured const from an
 * object literal or what a repository function returns.
 */
function operandSources(e: TS.Expression, depth = 8): TS.Expression[] {
  const own = operandsOf(e)
  if (own || !depth) return own ?? []
  e = heldBy(e)
  if (ts.isAwaitExpression(e)) return operandSources(e.expression, depth - 1)
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return returnsOf(e).flatMap(r => operandSources(r, depth - 1))
  if (ts.isCallExpression(e) || ts.isNewExpression(e)) return (e.arguments ?? []).flatMap(a => operandSources(a, depth - 1))
  if (ts.isPropertyAccessExpression(e)) return memberSources(e.expression, e.name.text, depth - 1)
  const d = ts.isIdentifier(e) ? aliased(checker.getSymbolAtLocation(e))?.valueDeclaration : undefined
  if (!d || !ts.isBindingElement(d) || !ts.isObjectBindingPattern(d.parent)) return []
  const name = d.propertyName ?? d.name, init = constInit(d.parent.parent)
  return init && ts.isIdentifier(name) ? memberSources(init, name.text, depth - 1) : []
}

/** The operandSources of the property `name` of an object literal an expression holds, or of the values a repository function it calls returns. */
function memberSources(e: TS.Expression, name: string, depth: number): TS.Expression[] {
  if (!depth) return []
  e = heldBy(e)
  if (ts.isAwaitExpression(e)) e = heldBy(e.expression)
  if (ts.isObjectLiteralExpression(e)) {
    // The last property or spread that supplies `name` gives its value, as at run time (`{ ...ui, ...services }`, #1217).
    const p = [...e.properties].reverse().find(p => p.name ? ts.isIdentifier(p.name) && p.name.text === name : ts.isSpreadAssignment(p) && !!checker.getTypeAtLocation(p.expression).getProperty(name))
    if (p && ts.isSpreadAssignment(p)) return memberSources(p.expression, name, depth - 1)
    const value = p && ts.isShorthandPropertyAssignment(p) ? constInit(checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration) : p && ts.isPropertyAssignment(p) ? p.initializer : undefined
    return value ? operandSources(value, depth - 1) : []
  }
  if (!ts.isCallExpression(e)) return []
  const fn = aliased(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e.expression) ? e.expression.name : e.expression))?.valueDeclaration
  return fn && ts.isFunctionLike(fn) ? returnsOf(fn).flatMap(r => memberSources(r, name, depth - 1)) : []
}

/** The values a function returns: its expression body, or the expressions of its own return statements. */
function returnsOf(fn: TS.SignatureDeclaration): TS.Expression[] {
  const body = (fn as TS.FunctionLikeDeclaration).body
  if (!body || !ts.isBlock(body)) return body ? [body] : []
  const found: TS.Expression[] = []
  const visit = (n: TS.Node): void => {
    if (ts.isReturnStatement(n)) { if (n.expression) found.push(n.expression) } else if (!ts.isFunctionLike(n) && !ts.isClassLike(n)) ts.forEachChild(n, visit)
  }
  visit(body)
  return found
}

/** Whether an expression is assigned (`=` or a compound assignment), incremented, decremented or deleted. */
function written(n: TS.Node): boolean {
  const at = n.parent
  return (ts.isBinaryExpression(at) && at.left === n && at.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && at.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
    || ((ts.isPrefixUnaryExpression(at) || ts.isPostfixUnaryExpression(at)) && (at.operator === ts.SyntaxKind.PlusPlusToken || at.operator === ts.SyntaxKind.MinusMinusToken))
    || ts.isDeleteExpression(at)
}

/**
 * A Prisma schema's models and views (A36), each named as the syntax tier's Prisma rule names its table: the first string of `@@map`, else
 * the model's name, in the schema `@@schema` names. Keyed by the Prisma Client accessor, the name with a lower-case first letter; the first
 * declaration of a name in path order wins.
 */
// shortcut: one map for every schema in the repository, so two clients whose schemas share a model name both resolve to the first; read the
// generator's output path to tell clients apart when a repository does that.
function readPrismaSchema(text: string): void {
  // Strings and comments become spaces, keeping offsets, so braces and attributes inside them are not read as structure.
  const code = text.replace(/"(?:[^"\\\n]|\\.)*"|\/\/.*/g, (m) => (m[0] === '"' ? `"${' '.repeat(m.length - 2)}"` : ' '.repeat(m.length)))
  let end = 0
  for (const m of code.matchAll(/^[ \t]*(?:model|view)[ \t]+(\w+)[ \t]*\{/gm)) {
    if (m.index < end) continue
    let depth = 1
    for (end = m.index + m[0].length; end < code.length && depth; end++) depth += code[end] === '{' ? 1 : code[end] === '}' ? -1 : 0
    const literal = (attribute: string) => {
      const at = new RegExp(`@@${attribute}\\s*\\([^)]*\\)`).exec(code.slice(m.index, end))
      return at ? /"((?:[^"\\\n]|\\.)*)"/.exec(text.slice(m.index + at.index, m.index + at.index + at[0].length))?.[1] : undefined
    }
    const model = m[1]!, name = literal('map') ?? model, schema = literal('schema')
    const accessor = model[0]!.toLowerCase() + model.slice(1)
    if (!prismaTables.has(accessor)) prismaTables.set(accessor, { qualified: schema ? `${schema}.${name}` : name, name })
  }
}

/** Whether an expression names `@prisma/client`'s PrismaClient, by its import's specifier, so the package need not be installed. */
const isPrismaClientName = (e: TS.Node) => {
  const imported = ts.isIdentifier(e) ? importedCallee(e) : undefined
  // A generated client (`output` in the schema's generator) is imported by a path, usually `.../generated/prisma/client` (#990).
  return imported?.name === 'PrismaClient' && (imported.module === '@prisma/client' || /(^|\/)(generated|prisma)(\/|$)/.test(imported.module))
}

/** Whether a client's initializer is `new PrismaClient(...)`, as written or through `.$extends(...)` calls and casts to PrismaClient. */
function isPrismaClientValue(e: TS.Expression): boolean {
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) return isPrismaClientValue(e.expression)
  if (ts.isAsExpression(e)) return (ts.isTypeReferenceNode(e.type) && isPrismaClientType(e.type.typeName)) || isPrismaClientValue(e.expression)
  if (ts.isNewExpression(e)) return isPrismaClientType(e.expression)
  return ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === '$extends' && isPrismaClientValue(e.expression.expression)
}

/** Whether a type or class name is PrismaClient or a repository class whose extends chain reaches it, as NestJS's `PrismaService` does. */
function isPrismaClientType(e: TS.Node, seen = new Set<TS.Node>()): boolean {
  if (isPrismaClientName(e)) return true
  const cls = aliased(checker.getSymbolAtLocation(e))?.declarations?.find(ts.isClassDeclaration)
  if (!cls || seen.has(cls)) return false
  seen.add(cls)
  const base = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression
  return !!base && isPrismaClientType(base, seen)
}

/**
 * A Prisma Client model access (A36): `client.<accessor>.<operation>(...)`, where the client is a variable, property or parameter declared
 * with the type PrismaClient, or a repository class extending it, or created with `new` of either, also through an import of a module-level client.
 */
// shortcut: a client typed through an alias, a factory's return type or `$extends` is not recognised, nor a transaction's client
// parameter; follow the checker's type when a repository needs them.
const prismaShape = (n: TS.Node): n is TS.CallExpression & { expression: TS.PropertyAccessExpression & { expression: TS.PropertyAccessExpression } } =>
  ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isPropertyAccessExpression(n.expression.expression) && !n.expression.expression.name.text.startsWith('$')
function prismaAccess(n: TS.Node): { site: TS.PropertyAccessExpression; accessor: string; operation: string } | undefined {
  // An import of @prisma/client is how isPrismaClientName knows the client, so without one in the program nothing is typed.
  if (!prismaShape(n) || !has('prisma')) return undefined
  const model = n.expression.expression, client = model.expression
  const decl = aliased(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(client) ? client.name : client))?.valueDeclaration
  if (decl && ts.isExportAssignment(decl)) return isPrismaClientValue(decl.expression) ? { site: n.expression, accessor: model.name.text, operation: n.expression.name.text } : undefined
  if (!decl || !(ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl) || ts.isParameter(decl))) return undefined
  const typed = !!decl.type && ts.isTypeReferenceNode(decl.type) && isPrismaClientType(decl.type.typeName)
  const created = !!decl.initializer && isPrismaClientValue(decl.initializer)
  return typed || created ? { site: n.expression, accessor: model.name.text, operation: n.expression.name.text } : undefined
}

/** A36: a Prisma Client model access references its model's table; an accessor that names no model of the schemas is unresolved. */
function prismaFact(call: TS.CallExpression, p: string, sf: TS.SourceFile): Record<string, unknown> | undefined {
  const access = prismaAccess(call)
  if (!access) return undefined
  const table = prismaTables.get(access.accessor)
  return {
    type: 'references', origin: 'framework_adapter', site: { path: p, range: range(sf, access.site.getStart(sf), access.site.getEnd()) },
    ...(table ? { resolution: 'resolved', target: { symbol: `fw#table#${table.qualified}` } } : { resolution: 'unresolved', reason: 'unknown_name' }),
    detail: { rule: 'prisma_client', accessor: access.accessor, operation: access.operation },
  }
}

// ---- HTTP clients (FR250 to FR252): `fetch` and `axios` calls whose path the code writes as a literal ----
const CLIENT_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'])
/** A path expression's text with each non-literal part a `{param}`: `known` is false when the expression starts with one (a base URL held in a variable). Undefined for anything that is no string. */
function pathText(e: TS.Expression, depth = 0): { text: string; known: boolean } | undefined {
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) return pathText(e.expression, depth)
  if (ts.isStringLiteralLike(e)) return { text: e.text, known: true }
  if (ts.isTemplateExpression(e)) {
    // A span that is a module constant is its text; any other is a parameter.
    const spans = e.templateSpans.map((s) => ({ part: pathText(s.expression, depth + 1), after: s.literal.text }))
    return { text: e.head.text + spans.map((s) => `${s.part?.known ? s.part.text : '{param}'}${s.after}`).join(''), known: e.head.text !== '' || !!spans[0]?.part?.known }
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = pathText(e.left, depth), r = pathText(e.right, depth)
    // A string on either side makes `+` concatenation; a side that is no literal stands for one parameter.
    if (!l && !r) return undefined
    const side = (x: { text: string; known: boolean } | undefined) => x ?? { text: '{param}', known: false }
    return { text: side(l).text + side(r).text, known: side(l).known }
  }
  // A module constant, followed a few steps as the Python rule follows one.
  if (ts.isIdentifier(e) && depth < 3) {
    const d = checker.getSymbolAtLocation(e)?.valueDeclaration
    if (d && ts.isVariableDeclaration(d) && d.initializer && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const) return pathText(d.initializer, depth + 1)
  }
  return undefined
}
/** A component's options object: what `export default` holds, directly or as defineComponent's argument. */
function optionsOf(sf: TS.SourceFile): TS.ObjectLiteralExpression | undefined {
  const e = unwrap(sf.statements.find((s): s is TS.ExportAssignment => ts.isExportAssignment(s) && !s.isExportEquals)?.expression)
  const o = e && ts.isCallExpression(e) ? unwrap(e.arguments[0]) : e
  return o && ts.isObjectLiteralExpression(o) ? o : undefined
}

/** An expression without the wrappers that only change its type: parentheses, `as`, `satisfies`, `!` and `<T>`. */
function unwrap(e: TS.Expression | undefined): TS.Expression | undefined {
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e))) e = e.expression
  return e
}
const stringProp = (given: TS.Expression | undefined, name: string): { value: TS.Expression } | undefined => {
  const o = unwrap(given)
  if (!o || !ts.isObjectLiteralExpression(o)) return undefined
  const prop = o.properties.find((x): x is TS.PropertyAssignment => ts.isPropertyAssignment(x) && (ts.isIdentifier(x.name) || ts.isStringLiteralLike(x.name)) && x.name.text === name)
  return prop && { value: prop.initializer }
}
/** Whether an identifier is the global `fetch`: nothing in the repository declares it. */
const isGlobal = (id: TS.Identifier) => (checker.getSymbolAtLocation(id)?.declarations ?? []).every((d) => program!.isSourceFileDefaultLibrary(d.getSourceFile()))
/** The axios instance a name is: `axios` itself or a variable initialised by `axios.create(...)`, with the literal `baseURL` of the latter (null when it is not a literal). */
function axiosClient(root: TS.Expression): { base: string | null } | undefined {
  if (!ts.isIdentifier(root)) return undefined
  const imported = importedCallee(root)
  if (imported?.module === 'axios' && imported.name === 'default') return { base: '' }
  const d = checker.getSymbolAtLocation(root)?.valueDeclaration
  const init = d && ts.isVariableDeclaration(d) ? d.initializer : undefined
  if (!init || !ts.isCallExpression(init) || !ts.isPropertyAccessExpression(init.expression) || init.expression.name.text !== 'create') return undefined
  const made = axiosClient(init.expression.expression)
  if (!made) return undefined
  const base = stringProp(init.arguments[0], 'baseURL')?.value, text = base && pathText(base)
  return { base: !base ? '' : text && text.known ? text.text : null }
}
/** The endpoint `VERB path` a `fetch` or `axios` call names, as the Python client rule names it: no scheme, host, query or outer slash, each interpolation a `{param}`. */
function httpClient(call: TS.CallExpression): { endpoint: string; rule: 'fetch_client' | 'axios_client'; prefixUnknown: boolean; absolute: boolean } | undefined {
  const callee = call.expression, args = call.arguments
  let rule: 'fetch_client' | 'axios_client', verb = 'GET', target: TS.Expression | undefined, config: TS.Expression | undefined, base: string | null = ''
  if (ts.isIdentifier(callee) && callee.text === 'fetch' && isGlobal(callee)) { rule = 'fetch_client'; target = args[0]; config = args[1] }
  else {
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined
    const client = axiosClient(ts.isPropertyAccessExpression(callee) ? callee.expression : callee)
    if (!client) return undefined
    rule = 'axios_client'; base = client.base
    const object = unwrap(args[0]) && ts.isObjectLiteralExpression(unwrap(args[0])!) ? unwrap(args[0]) : undefined
    if (method && CLIENT_VERBS.has(method)) { verb = method.toUpperCase(); target = args[0] }
    else if (method === 'request' || !method) { target = object ? stringProp(object, 'url')?.value : args[0]; config = object ?? args[1] }
    else return undefined
  }
  const m = stringProp(config, 'method')?.value
  if (m) verb = ts.isStringLiteralLike(m) ? m.text.toUpperCase() : 'ANY'
  const written = target && pathText(target)
  if (!written) return undefined
  // A leading interpolation, or a base the client does not state, is a prefix the code does not say.
  let text = written.text
  const prefixUnknown = !written.known || base === null
  if (!written.known) text = text.replace(/^(?:\{param\})+/, '')
  else if (base) text = `${base.replace(/\/+$/, '')}/${text.replace(/^\/+/, '')}`
  // A path starts with `/` or a scheme, or is relative to a base URL and shaped like a route (`rates/add`); a prefix we do not know needs the `/` that ends it.
  if (!(/^(\/|https?:\/\/)/.test(text) || (!prefixUnknown && /^[\w.{}-]+(\/[\w.{}-]+)+(\?|$)/.test(text)))) return undefined
  const clean = text.replace(/^https?:\/\/[^/]*/, '').split(/[?#]/)[0]!.replace(/^\/+|\/+$/g, '')
  // A URL that names its host states its whole path: no base adds a prefix to it (#865).
  return clean ? { endpoint: `${verb} ${clean}`, rule, prefixUnknown, absolute: /^https?:\/\//.test(text) } : undefined
}

const EXPRESS_VERBS = new Map([['get', 'GET'], ['post', 'POST'], ['put', 'PUT'], ['patch', 'PATCH'], ['delete', 'DELETE'], ['options', 'OPTIONS'], ['head', 'HEAD'], ['all', 'ANY']])
const NEST_VERBS = new Map([['Get', 'GET'], ['Post', 'POST'], ['Put', 'PUT'], ['Patch', 'PATCH'], ['Delete', 'DELETE'], ['Options', 'OPTIONS'], ['Head', 'HEAD'], ['All', 'ANY']])

/** A call that may register an Express route (a path and a handler) or mount a router, or a class that may be a NestJS controller. */
function isRouteSite(n: TS.Node): n is TS.CallExpression | TS.ClassDeclaration {
  if (ts.isClassDeclaration(n)) return !!ts.getDecorators(n)?.length
  if (ts.isCallExpression(n) && vscodeCallee(n)) return true
  if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return false
  // `app.get('env')` reads a setting: a route has a path and at least one handler.
  // Hono mounts a sub-app with `app.route(prefix, sub)`.
  if (n.expression.name.text === 'route') return n.arguments.length === 2
  return n.expression.name.text === 'use' ? n.arguments.length > 0 : EXPRESS_VERBS.has(n.expression.name.text) && n.arguments.length > 1
}

/** A route path argument's strings: a string literal, or an array of them as Express and NestJS both accept; undefined for anything else. */
function literalPaths(e: TS.Expression): string[] | undefined {
  const items = ts.isArrayLiteralExpression(e) ? [...e.elements] : [e]
  return items.every((i) => ts.isStringLiteralLike(i)) ? items.map((i) => (i as TS.StringLiteralLike).text) : undefined
}
const joinPath = (a: string, b: string) => `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`
/** An endpoint's qualified name as the C# rules write it: the verb, then the path without outer slashes, each `:param` written `{param}`. */
const endpointName = (verb: string, route: string) => `${verb} ${route.replace(/:(\w+)(?:\([^)]*\))?(\??)/g, '{$1$2}').replace(/^\/+|\/+$/g, '') || '/'}`

/** The variable holding an Express application or router that an expression names, followed through imports, default exports and `module.exports` (#962). */
function expressReceiver(e: TS.Expression, seen = new Set<TS.Node>()): { key: string; kind: 'app' | 'router' } | undefined {
  // A call of a workspace function (`app.route('/p', makeRoutes())`) names what that function returns (#1006).
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
    const sym = aliased(checker.getSymbolAtLocation(e.expression)), fn = sym?.valueDeclaration
    if (!fn || seen.has(fn)) return undefined
    seen.add(fn)
    const body = ts.isFunctionDeclaration(fn) ? fn.body : ts.isVariableDeclaration(fn) && fn.initializer && isFunctionLike(fn.initializer) ? (fn.initializer as TS.ArrowFunction).body : undefined
    // shortcut: only the function's top-level `return x` (or an arrow's expression body) is read, not returns nested in branches.
    const returned = body && (ts.isBlock(body) ? body.statements.find(ts.isReturnStatement)?.expression : body)
    return returned && ts.isIdentifier(returned) ? expressReceiver(returned, seen) : undefined
  }
  if (!ts.isIdentifier(e)) return undefined
  const sym = aliased(checker.getSymbolAtLocation(e)), decl = sym?.valueDeclaration ?? sym?.declarations?.[0]
  if (!decl || seen.has(decl)) return undefined
  seen.add(decl)
  if (ts.isExportAssignment(decl)) return expressReceiver(decl.expression, seen)
  // `const app = require('./app')` reaches the `module.exports = x` of that module: x names the receiver, or is one.
  if (ts.isBinaryExpression(decl) && decl.operatorToken.kind === ts.SyntaxKind.EqualsToken && decl.left.getText() === 'module.exports') return ts.isIdentifier(decl.right) ? expressReceiver(decl.right, seen) : valueReceiver(decl.right, keyOf(decl.right))
  if (!ts.isVariableDeclaration(decl) || !decl.initializer) return undefined
  // `const router = await createRouter(deps)` is what the factory returns (#1015).
  const init = ts.isAwaitExpression(decl.initializer) ? decl.initializer.expression : decl.initializer
  return valueReceiver(init, keyOf(decl)) ?? (ts.isCallExpression(init) ? expressReceiver(init, seen) : undefined)
}

/** Whether a value is a new Express application or router (or Hono application), under the key of what holds it. */
function valueReceiver(init: TS.Expression, key: string): { key: string; kind: 'app' | 'router' } | undefined {
  // `new Hono()` from hono is an application whose routes read as Express's do.
  if (ts.isNewExpression(init)) {
    const hono = importedCallee(init.expression)
    return hono?.module === 'hono' && hono.name === 'Hono' ? { key, kind: 'app' } : undefined
  }
  if (!ts.isCallExpression(init)) return undefined
  const callee = importedCallee(init.expression)
  const kind = callee?.module !== 'express' ? undefined : callee.name === 'default' ? 'app' : callee.name === 'Router' ? 'router' : undefined
  return kind && { key, kind }
}

/**
 * Why a route call on a value another module hands over could not be read (#962): the receiver is bound to the export of a workspace module
 * that mentions `express`, yet that export is no `express()` or `Router()` the rules follow (a factory's result, a member). Undefined for any other receiver, such as a database client.
 */
// shortcut: "mentions express" is a text test of the module; a module that wraps express in another package is not recognised.
function unreadReceiver(e: TS.Expression): string | undefined {
  const sym = ts.isIdentifier(e) ? checker.getSymbolAtLocation(e) : undefined
  if (!sym || !(sym.flags & ts.SymbolFlags.Alias)) return undefined
  const from = aliased(sym)?.declarations?.[0]?.getSourceFile()
  return from && from !== e.getSourceFile() && inWorkspace(from.fileName) && /['"]express['"]/.test(from.text)
    ? `\`${(e as TS.Identifier).text}\` comes from ${rel(from.fileName)}, whose export is not an express() application or Router() the rules can read`
    : undefined
}

/** The code an Express route runs: its last handler, named or inline (an inline one becomes a function symbol, as A5 makes function-valued variables), else the code that registers it. */
function expressHandler(call: TS.CallExpression, file: string): RouteSite['handler'] {
  const last = call.arguments[call.arguments.length - 1]!, sf = call.getSourceFile()
  if (isFunctionLike(last)) {
    const known = declLocal.get(keyOf(last))
    if (known) return known
    const name = `${call.expression.getText(sf)}(${call.arguments[0]!.getText(sf)})`, qualified = `${noExt(file)}:${name}`
    const r = range(sf, last.getStart(sf), last.getEnd()), local = unique(`${file}#function#${qualified}`)
    declLocal.set(keyOf(last), local)
    symbolsByFile.get(file)!.push({ local_id: local, path: file, kind: 'function', name, qualified_name: qualified, range: r, signature: signatureOf(name, last as TS.ArrowFunction) })
    return local
  }
  // A cold index that releases each program names it once every program's declarations are known (#1303).
  return routesLater ? { at: [call.pos, call.end, call.kind] as [number, number, number] } : namedHandler(call)
}
function namedHandler(call: TS.CallExpression): string {
  const named = resolveCall(call.arguments[call.arguments.length - 1]!)
  return named.resolution === 'resolved' && named.target && 'symbol' in named.target ? named.target.symbol : owner(call)!
}
/** Whether a named route handler is left for later (expressHandler). */
let routesLater = false

/** A route as written: its site, verb, paths (undefined when not literal), the receiver whose mounts prefix it, and the code it runs (or where its call is, to name it later). */
type RouteSite = { file: string; range: Range; verb: string; paths: string[] | undefined; receiver?: string; handler: string | { at: [number, number, number] }; rule: 'express_route' | 'nestjs_route'; unread?: string }
/** The routes, receivers and mounts read from route sites, in path order, until indexRoutes declares their endpoints. */
const routesRead = { routes: [] as RouteSite[], receivers: new Map<string, 'app' | 'router'>(), mounts: [] as Array<{ file: string; parent: string; child: string; prefixes: string[] | undefined }> }

/** NestJS: each verb decorator on a method of a `@Controller` class, under each of the controller's paths. */
function nestRoutes(cls: TS.ClassDeclaration, file: string): RouteSite[] {
  const controller = (ts.getDecorators(cls) ?? []).map((d) => importedDecorator(d, '@nestjs/common')).find((d) => d?.name === 'Controller')
  if (!controller) return []
  const pathsOf = (call: TS.CallExpression) => (call.arguments[0] ? literalPaths(call.arguments[0]) : [''])
  // `@Controller({ path, version })` prefixes like `@Controller(path)` (#991); no `path` is no prefix, one that is not literal is unread.
  const options = controller.call.arguments[0], optionPath = options && ts.isObjectLiteralExpression(options) ? options.properties.find((x): x is TS.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText() === 'path')?.initializer : undefined
  const prefixes = options && ts.isObjectLiteralExpression(options) ? (optionPath ? literalPaths(optionPath) : ['']) : pathsOf(controller.call)
  return cls.members.flatMap((m) => {
    const handler = declLocal.get(keyOf(m))
    return !handler || !ts.canHaveDecorators(m) ? [] : (ts.getDecorators(m) ?? []).flatMap((d): RouteSite[] => {
      const route = importedDecorator(d, '@nestjs/common'), verb = route && NEST_VERBS.get(route.name)
      if (!route || !verb) return []
      const paths = pathsOf(route.call)
      const sf = route.call.getSourceFile()
      return [{ file, range: range(sf, route.call.getStart(sf), route.call.getEnd()), verb, paths: prefixes && paths && prefixes.flatMap((pre) => paths.map((p) => joinPath(pre, p))), handler, rule: 'nestjs_route' }]
    })
  })
}

/** The path prefix a Backstage backend plugin serves under, for a call inside its `createBackendPlugin({ pluginId: 'x' })`: `/api/x`, or '' when the id is not a literal. */
function backendBase(n: TS.Node): string {
  for (let p: TS.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'createBackendPlugin') {
      const id = stringProp(p.arguments[0], 'pluginId')?.value
      return id && ts.isStringLiteralLike(id) ? `/api/${id.text}` : ''
    }
  }
  return ''
}

/**
 * Inbound HTTP endpoints (A7, A9) with the C# rules' fact shapes: each endpoint, named by verb and path, exposes the code that handles it,
 * declared once, by the smallest path that registers it, at its first site there (#687). Express: `<verb>(path, ...handlers)` on a value of `express()` or `express.Router()`,
 * under every chain of `use(prefix, router)` mounts up to an application. NestJS: the verb decorators of a `@Controller` class's methods.
 * A path or mount prefix that is not a string literal, or a router no application mounts, leaves the handler's exposes unresolved.
 */
// shortcut: `app.route(path).get(...)`, receivers that are parameters or properties, an app or router another file hands over other than as `module.exports = x`, and NestJS's global
// prefix and RouterModule are not modelled; add them when a repository relies on them.
function indexRoutes(progress: () => void): void {
  readRoutes(progress)
  declareRoutes(progress)
}
/** The routes, receivers and mounts of the route sites in routeSites (indexRoutes). */
function readRoutes(progress: () => void): void {
  const { routes, receivers, mounts } = routesRead
  for (const node of routeSites) {
    progress()
    const file = rel(node.getSourceFile().fileName)
    use(projectOf.get(file)!)
    // Only a route site that is one (a NestJS controller, a call on an Express value) is read by every file's analysis; the rest (a `db.get(sql, args)`, a TypeORM entity) read symbols only (#479).
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) continue // a VS Code registration, read by indexVscode
    if (ts.isClassDeclaration(node)) { const found = nestRoutes(node, file); if (found.length) globalSites.get(file)!.push(node.pos); routes.push(...found); continue }
    const access = node.expression as TS.PropertyAccessExpression, args = node.arguments
    // Backstage's `httpRouter.use(router)` mounts under `/api/<pluginId>` when `createBackendPlugin({ pluginId: 'x' })` names it literally (#1015).
    const backend = access.name.text === 'use' && /(^|\.)httpRouter$/.test(access.expression.getText()) ? backendBase(node) : undefined
    const recv = backend !== undefined ? { key: `httpRouter|${file}`, kind: 'app' as const } : expressReceiver(access.expression)
    const unread = !recv && access.name.text !== 'use' && access.name.text !== 'route' && (literalPaths(args[0]!) !== undefined || !!(checker.getTypeAtLocation(args[0]!).flags & ts.TypeFlags.StringLike)) ? unreadReceiver(access.expression) : undefined
    if (!recv && !unread) continue
    globalSites.get(file)!.push(node.pos)
    const sf = node.getSourceFile(), at = () => range(sf, node.getStart(sf), node.getEnd())
    if (!recv) { routes.push({ file, range: at(), verb: EXPRESS_VERBS.get(access.name.text)!, paths: undefined, handler: expressHandler(node, file), rule: 'express_route', unread }); continue }
    receivers.set(recv.key, recv.kind)
    if (access.name.text === 'route') {
      const child = expressReceiver(args[1]!)
      if (child) { receivers.set(child.key, child.kind); mounts.push({ file, parent: recv.key, child: child.key, prefixes: literalPaths(args[0]!) }) }
      continue
    }
    if (access.name.text !== 'use') {
      routes.push({ file, range: at(), verb: EXPRESS_VERBS.get(access.name.text)!, paths: literalPaths(args[0]!), receiver: recv.key, handler: expressHandler(node, file), rule: 'express_route' })
      continue
    }
    // A leading string is the mount path; without one, every router passed is mounted at the receiver's own path.
    const first = args[0]!, prefixed = literalPaths(first) !== undefined || !!(checker.getTypeAtLocation(first).flags & ts.TypeFlags.StringLike)
    for (const a of prefixed ? args.slice(1) : args) {
      const child = expressReceiver(ts.isAwaitExpression(a) ? a.expression : a)
      const own = prefixed ? literalPaths(first) : [''], under = backend ? own?.map((p) => joinPath(backend, p)) : own
      if (child) { receivers.set(child.key, child.kind); mounts.push({ file, parent: recv.key, child: child.key, prefixes: under }) }
    }
  }
}
/** Each endpoint of the routes read (readRoutes), declared by the first site that names it, and what it exposes. */
function declareRoutes(progress: () => void): void {
  const { routes, receivers, mounts } = routesRead
  /** The paths a receiver serves under, one per chain of mounts up to an application; null where a prefix is not a literal. */
  const prefixesOf = (key: string, seen: Set<string>): Array<string | null> => {
    const parents = mounts.filter((m) => m.child === key)
    if (!parents.length) return receivers.get(key) === 'app' ? [''] : []
    return parents.flatMap((m) => (seen.has(m.parent) ? [] : !m.prefixes ? [null] : prefixesOf(m.parent, new Set([...seen, m.parent])).flatMap((outer) => (outer === null ? [null] : m.prefixes!.map((p) => joinPath(outer, p))))))
  }
  const declared = declaredEndpoints
  for (const r of routes) {
    progress()
    const site = { path: r.file, range: r.range }
    const facts = routeFacts.get(r.file) ?? routeFacts.set(r.file, []).get(r.file)!
    const unresolved = (why: string) => facts.push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: r.handler }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: r.rule, why } })
    if (r.unread) { unresolved(r.unread); continue }
    if (!r.paths) { unresolved('the route path is not a string literal'); continue }
    const prefixes = r.receiver ? prefixesOf(r.receiver, new Set([r.receiver])) : ['']
    if (!prefixes.length) unresolved('no application mounts the router where the rules can read it')
    if (prefixes.includes(null)) unresolved('a mount prefix is not a string literal')
    for (const name of new Set(prefixes.flatMap((pre) => (pre === null ? [] : r.paths!.map((p) => endpointName(r.verb, joinPath(pre, p))))))) {
      const id = `fw#endpoint#${name}`
      if (!declared.has(id)) { declared.add(id); symbolsByFile.get(r.file)!.push({ local_id: id, path: r.file, kind: 'endpoint', name, qualified_name: name, range: site.range, signature: null }) }
      facts.push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: r.handler }, detail: { rule: r.rule } })
    }
  }
  routes.length = mounts.length = 0
  receivers.clear()
}

/** Endpoints already declared by a file, so one several files name is declared by the first (smallest) path. */
const declaredEndpoints = new Set<string>()
/** A Next.js route file's verdict by path, in its unit's id: whether a sibling `page` file exists changes its facts though neither file's text does (FR9600). */
const nextKeys = new Map<string, string>()
const NEXT_VERBS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const nextRoots = new Map<string, boolean>()
/** Whether a directory is a Next.js application's root: its package.json depends on `next`. */
function isNextRoot(dir: string): boolean {
  if (!nextRoots.has(dir)) {
    const json = files.some((f) => f.path === (dir ? `${dir}/package.json` : 'package.json')) ? readJson(path.join(workspace, dir, 'package.json')) : undefined
    nextRoots.set(dir, !!json && ['dependencies', 'devDependencies', 'peerDependencies'].some((k) => json[k] && typeof json[k] === 'object' && 'next' in json[k]))
  }
  return nextRoots.get(dir)!
}
/** A route segment as an endpoint name writes it: `[id]` is `{id}`, `[...rest]` and `[[...rest]]` are catch-alls `{*rest}` and `{*rest?}`; a route group `(g)` is no segment. */
const nextSegment = (s: string) => (/^\(.*\)$/.test(s) ? '' : s.replace(/^\[\[\.\.\.(.+)\]\]$/, '{*$1?}').replace(/^\[\.\.\.(.+)\]$/, '{*$1}').replace(/^\[(.+)\]$/, '{$1}'))

/**
 * Next.js server routes (#876, FR9600 to FR9607), declared by where the file is: in an application (a package that depends on `next`), the
 * exported `GET`, `POST`, ... of an App Router `app/**\/route.ts` and the default export of a Pages Router `pages/api/**`. Each endpoint
 * (`GET api/orders/{id}`, or `ANY api/health` for a pages handler) exposes the code that handles it, rule nextjs_route. A `route` file beside a
 * `page` file, or under a private (`_x`) or parallel-route (`@x`) folder, is no endpoint, and its exports say why.
 */
// shortcut: intercepting routes `(.)x`, `basePath`, `i18n` locales, `pageExtensions` and `rewrites` in next.config are not read; add them when a repository relies on them.
/**
 * The endpoints and facts of each file a pass over every file declares, by its path, when they wait for indexRoutes to declare its own
 * first: a cold index that releases each program reads them as each program is read (#1303). Undefined: they are declared at once.
 */
let declaredLater: Array<[string, Array<() => void>]> | undefined
const declare = (p: string, writes: Array<() => void>) => { if (declaredLater) declaredLater.push([p, writes]); else for (const w of writes) w() }
const factsOf = (p: string) => routeFacts.get(p) ?? routeFacts.set(p, []).get(p)!
function indexNextRoutes(progress: () => void, only?: Project): void {
  const listed = new Set(files.map((f) => f.path))
  for (const p of [...projectOf.keys()].sort()) {
    if (only && projectOf.get(p) !== only) continue
    progress()
    const m = /^(?:(.*?)\/)?(src\/)?(app|pages)\/(.*?)([^/]+)\.(?:[cm]?[jt]s|[jt]sx)$/.exec(p)
    if (!m || /\.d\.[cm]?ts$/.test(p)) continue
    const [, root = '', , kind, dirs = '', stem = ''] = m
    // The lazy root capture also swallows a `src` directory (`src/app/...` at the package root gives root 'src'), so try the root without it too.
    if (!(isNextRoot(root) || (/(^|\/)src$/.test(root) && isNextRoot(root.replace(/\/?src$/, '')))) || (kind === 'app' ? stem !== 'route' : !dirs.startsWith('api/'))) continue
    const sf = projectOf.get(p)!.program.getSourceFile(path.join(workspace, p))
    if (!sf) continue
    use(projectOf.get(p)!)
    const segments = (dirs.split('/').filter(Boolean)).concat(kind === 'pages' && stem !== 'index' ? [stem] : [])
    const name = (verb: string) => endpointName(verb, segments.map(nextSegment).filter(Boolean).join('/'))
    const why = kind === 'app'
      ? segments.some((s) => /^[_@]/.test(s)) ? 'the route is under a private (_) or parallel-route (@) folder, which the app router ignores'
        : segments.some((s) => /^\(\.{1,3}\)/.test(s)) ? 'the route is under an intercepting route, which handles navigations and is no endpoint'
          : ['tsx', 'ts', 'jsx', 'js'].some((e) => listed.has(`${path.posix.dirname(p)}/page.${e}`)) ? 'a page file at the same segment already serves it: a route handler cannot share one' : undefined
      : /\.(test|spec)\.\w+$/.test(p) ? 'a test file under pages is not an API route' : undefined
    const modSym = checker.getSymbolAtLocation(sf)
    const exported = modSym ? checker.getExportsOfModule(modSym).filter((s) => (kind === 'app' ? NEXT_VERBS.has(s.name) : s.name === 'default')) : []
    nextKeys.set(p, `${exported.map((s) => s.name).sort().join(',')}:${why ?? ''}`)
    const writes: Array<() => void> = []
    for (const exp of exported) {
      const verb = kind === 'app' ? exp.name : 'ANY', target = aliased(exp), decl = exp.declarations?.[0] ?? target?.declarations?.[0]
      if (!decl) continue
      const handlerDecl = target?.valueDeclaration ?? target?.declarations?.[0]
      const handler = (handlerDecl && (declLocal.get(keyOf(handlerDecl)) ?? (ts.isVariableDeclaration(handlerDecl) && handlerDecl.initializer ? declLocal.get(keyOf(handlerDecl.initializer)) : undefined))) ?? declLocal.get(keyOf(sf))!
      const named = ts.getNameOfDeclaration(decl), at = ts.isExportAssignment(decl) || !named ? [decl.getStart(sf), Math.min(decl.getEnd(), decl.getStart(sf) + 'export default'.length)] : [named.getStart(sf), named.getEnd()]
      const site = { path: p, range: range(sf, at[0]!, at[1]!) }
      if (why) { writes.push(() => factsOf(p).push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: handler }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'nextjs_route', why } })); continue }
      const endpoint = name(verb), id = `fw#endpoint#${endpoint}`
      writes.push(() => {
        if (!declaredEndpoints.has(id)) { declaredEndpoints.add(id); symbolsByFile.get(p)!.push({ local_id: id, path: p, kind: 'endpoint', name: endpoint, qualified_name: endpoint, range: site.range, signature: null }) }
        factsOf(p).push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: handler }, detail: { rule: 'nextjs_route' } })
      })
    }
    declare(p, writes)
  }
}

/**
 * TanStack Router file routes (FR11150 to FR11153): `export const Route = createFileRoute('/order/$orderId')({ component })` (or `createLazyFileRoute`),
 * imported from a `@tanstack/*` package, declares a page route by the path it names. The route's endpoint `ROUTE order/{orderId}` (`$x` is `{x}`, a
 * bare `$` a splat `{*splat}`, a pathless `_x` segment none, the root `ROUTE / (root)`) exposes the `Route` constant, which makes the route module an entry point; the component it names is reached from it.
 * A route whose path is not a string literal is still a route, named by the expression and marked `path_read: false`, never an unused claim.
 */
// shortcut: only the exported `Route` constant of a module; code-based `createRoute` trees and the generated route tree are not read.
function indexTanstackRoutes(progress: () => void, only?: Project): void {
  for (const p of [...projectOf.keys()].sort()) {
    if (only && projectOf.get(p) !== only) continue
    progress()
    const sf = projectOf.get(p)!.program.getSourceFile(path.join(workspace, p))
    if (!sf || !/create(?:LazyFileRoute|FileRoute|RootRoute)/.test(sf.text)) continue
    const writes: Array<() => void> = []
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st) || !st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue
      for (const d of st.declarationList.declarations) {
        const call = d.initializer && ts.isCallExpression(d.initializer) ? d.initializer : undefined
        if (!call || !ts.isIdentifier(d.name) || d.name.text !== 'Route') continue
        use(projectOf.get(p)!)
        const callee = ts.isCallExpression(call.expression) ? call.expression : call, made = importedCallee(callee.expression)
        const root = made?.name === 'createRootRoute' || made?.name === 'createRootRouteWithContext'
        if (!made || !/^@tanstack\//.test(made.module) || !(root || ['createFileRoute', 'createLazyFileRoute'].includes(made.name))) continue
        const handler = declLocal.get(keyOf(d))
        if (!handler) continue
        const arg = root ? undefined : callee.arguments[0], site = { path: p, range: range(sf, d.name.getStart(sf), d.name.getEnd()) }
        const literal = root || (!!arg && ts.isStringLiteralLike(arg))
        // A path the adapter cannot read still makes the module a route: it is named by the expression, and the exposes says the path is unread.
        // A pathless layout (`_x`) adds no segment; the root is `/`; an index keeps its trailing slash. A layout, a root and a lazy route share a path with another module, so each says what it is.
        const segs: string[] = literal && !root ? (arg as TS.StringLiteralLike).text.split('/') : [], pathless = (x: string) => /^_[^_]/.test(x)
        const url = segs.filter((x) => !pathless(x)).map((x) => (x === '$' ? '{*splat}' : x.startsWith('$') ? `{${x.slice(1)}}` : x)).join('/')
        const endpoint = !literal ? `ROUTE ${arg ? arg.getText(sf) : '?'}` : root ? 'ROUTE / (root)'
          : `${endpointName('ROUTE', url)}${url.endsWith('/') && url !== '/' ? '/' : ''}${made.name === 'createLazyFileRoute' ? ' (lazy)' : pathless(segs.filter(Boolean).at(-1) ?? '') ? ` (layout ${segs.filter(Boolean).at(-1)})` : ''}`, id = `fw#endpoint#${endpoint}`
        writes.push(() => {
          if (!declaredEndpoints.has(id)) { declaredEndpoints.add(id); symbolsByFile.get(p)!.push({ local_id: id, path: p, kind: 'endpoint', name: endpoint, qualified_name: endpoint, range: site.range, signature: null }) }
          factsOf(p).push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: handler }, detail: { rule: 'tanstack_route', ...(literal ? {} : { path_read: 'false', why: 'the route path is not a string literal, so it is not read' }) } })
        })
      }
    }
    declare(p, writes)
  }
}

type NgDecl = { node: TS.ClassDeclaration; kind: 'Component' | 'NgModule'; args: TS.Expression | undefined }
const ngDecl = (node: TS.Node): NgDecl | undefined => {
  if (!ts.isClassDeclaration(node)) return undefined
  for (const d of ts.getDecorators(node) ?? []) {
    const c = importedDecorator(d, '@angular/core')
    if (c?.name === 'Component' || c?.name === 'NgModule') return { node, kind: c.name, args: c.call.arguments[0] }
  }
  return undefined
}
/** The classes an array property of a decorator's object (`imports`, `declarations`, `exports`) names; what resolves to no class of the workspace is left out. */
function ngList(decl: NgDecl, key: string): TS.ClassDeclaration[] {
  const list = unwrap(stringProp(decl.args, key)?.value)
  return !list || !ts.isArrayLiteralExpression(list) ? [] : list.elements.flatMap((e) => {
    const sym = ts.isIdentifier(e) ? aliased(checker.getSymbolAtLocation(e)) : undefined
    const cls = sym?.declarations?.find(ts.isClassDeclaration)
    return cls && ngDecl(cls) ? [cls] : []
  })
}
/** The components a class puts in scope: itself when it is one, what a module exports when it is not. */
function ngExported(cls: TS.ClassDeclaration, seen = new Set<TS.Node>()): TS.ClassDeclaration[] {
  const d = ngDecl(cls)
  if (!d || seen.has(cls)) return []
  seen.add(cls)
  return d.kind === 'Component' ? [cls] : ngList(d, 'exports').flatMap((c) => ngExported(c, seen))
}
/** The element selectors of a component: `app-row`, not `[appRow]` or `.row`. */
function ngSelectors(cls: TS.ClassDeclaration): string[] {
  const selector = stringProp(ngDecl(cls)!.args, 'selector')?.value
  return selector && ts.isStringLiteralLike(selector) ? selector.text.split(',').map((x) => x.trim().toLowerCase()).filter((x) => /^[a-z][\w-]*$/.test(x)) : []
}

/**
 * Angular component templates (#882, FR9610 to FR9619): the `template` string or the `templateUrl` file of a `@Component`, read by offset.
 * A call of a method of the component in an expression (`(click)="save()"`, `{{ total() }}`) is a `calls` from the component, a read of
 * any other member a `references`, and an element whose name is the `selector` of a component in scope (the declaring module's declarations
 * and what its imports export, or a standalone component's `imports`) is a `renders` of it; an element with a dash no component in scope
 * claims is an unresolved `renders` with its name. Rule angular_template, at the tag or name in an inline template, and at the `templateUrl`
 * of the component's file for an HTML file, which is no source of this adapter (its line is `detail.template_line`).
 */
// shortcut: only element selectors, no attribute or class ones; `svc.load()` through a member's own members and a name a template binds that also names a member are not followed; a decorated Angular class is a global input, so an edit to one re-analyses every unit.
function indexAngular(progress: () => void): void {
  const decls: NgDecl[] = []
  for (const node of routeSites) {
    const d = ngDecl(node)
    if (d) { decls.push(d); globalSites.get(rel(node.getSourceFile().fileName))!.push(node.pos) }
  }
  const declaredBy = new Map<TS.ClassDeclaration, NgDecl[]>()
  for (const m of decls.filter((d) => d.kind === 'NgModule')) {
    use(projectOf.get(rel(m.node.getSourceFile().fileName))!)
    for (const c of ngList(m, 'declarations')) declaredBy.set(c, [...(declaredBy.get(c) ?? []), m])
  }
  for (const d of decls) {
    progress()
    if (d.kind !== 'Component' || !d.node.name) continue
    const sf = d.node.getSourceFile(), file = rel(sf.fileName)
    use(projectOf.get(file)!)
    const template = stringProp(d.args, 'template')?.value, url = stringProp(d.args, 'templateUrl')?.value
    let text: string | undefined, base = 0, htmlPath: string | undefined
    if (template && (ts.isStringLiteral(template) || ts.isNoSubstitutionTemplateLiteral(template))) { text = sf.text.slice(template.getStart(sf) + 1, template.getEnd() - 1); base = template.getStart(sf) + 1 }
    else if (url && ts.isStringLiteralLike(url)) {
      const abs = path.resolve(path.dirname(sf.fileName), url.text)
      htmlPath = rel(abs)
      text = inWorkspace(abs) ? ts.sys.readFile(abs) : undefined
    }
    const from = declLocal.get(keyOf(d.node))
    if (!from) continue
    if (text === undefined) {
      // A template the adapter cannot read is a limitation with its reason, never a silent gap (FR9620).
      const named = template ?? url
      if (named) (routeFacts.get(file) ?? routeFacts.set(file, []).get(file)!).push({ type: 'references', origin: 'framework_adapter', source: { symbol: from }, site: { path: file, range: range(sf, named.getStart(sf), named.getEnd()) }, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'angular_template', why: htmlPath ? `the template file ${htmlPath} is not in the captured workspace or cannot be read` : 'the template is not a string literal, so it is not read' } })
      continue
    }
    const { uses, locals } = readAngularTemplate(text)
    const declaring = declaredBy.get(d.node)
    const scope = [d.node, ...(declaring?.length ? declaring.flatMap((m) => [...ngList(m, 'declarations'), ...ngList(m, 'imports').flatMap((c) => ngExported(c))]) : ngList(d, 'imports').flatMap((c) => ngExported(c)))].filter((c) => ngDecl(c)?.kind === 'Component')
    const type = checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(d.node.name)!)
    const at = (start: number, end: number) => ({ path: file, range: htmlPath === undefined ? range(sf, base + start, base + end) : range(sf, url!.getStart(sf), url!.getEnd()) })
    const where = (start: number) => (htmlPath === undefined ? {} : { template: htmlPath, template_line: String(text!.slice(0, start).split('\n').length) })
    const facts = routeFacts.get(file) ?? routeFacts.set(file, []).get(file)!
    for (const u of uses) {
      if ('tag' in u) {
        if (!u.tag.includes('-') || /^(ng-|router-outlet$)/i.test(u.tag)) continue
        const found = [...new Set(scope.filter((c) => ngSelectors(c).includes(u.tag.toLowerCase())).map((c) => declLocal.get(keyOf(c))).filter((x): x is string => !!x))].sort()
        const detail = { rule: 'angular_template', inferred: 'an element is matched to a component by its selector', ...where(u.start) }
        facts.push({ type: 'renders', origin: 'framework_adapter', source: { symbol: from }, site: at(u.start, u.end), ...(found.length === 1 ? { resolution: 'resolved', target: { symbol: found[0] } } : found.length ? { resolution: 'ambiguous', reason: 'outside_capability', candidates: found } : { resolution: 'unresolved', reason: 'unknown_name' }), detail: found.length ? detail : { ...detail, name: u.tag, why: 'no component in scope has this selector' } })
        continue
      }
      const expr = ts.createSourceFile('template.ts', u.expr, ts.ScriptTarget.Latest, true)
      const walk = (n: TS.Node): void => {
        const parent = n.parent as { name?: TS.Node; label?: TS.Node } | undefined
        if (ts.isIdentifier(n) && parent && ((parent.name !== n || ts.isShorthandPropertyAssignment(n.parent)) && parent.label !== n) && !locals.has(n.text)) {
          const decl = checker.getPropertyOfType(type, n.text)?.valueDeclaration, target = decl && declLocal.get(keyOf(decl))
          if (decl && target && target !== from) {
            const called = ts.isCallExpression(n.parent) && n.parent.expression === n && ts.isMethodDeclaration(decl), start = u.start + n.getStart(expr)
            facts.push({ type: called ? 'calls' : 'references', origin: 'framework_adapter', source: { symbol: from }, site: at(start, u.start + n.getEnd()), resolution: 'resolved', target: { symbol: target }, detail: { rule: 'angular_template', inferred: 'a template expression is matched to a member of its component by name', ...(called ? {} : { use: 'value' }), ...where(start) } })
          }
        }
        ts.forEachChild(n, walk)
      }
      walk(expr)
    }
  }
}

const VSCODE_CALLS = new Set(['registerSingleton', 'registerAction2', 'registerWorkbenchContribution2'])
/** `registerWorkbenchContribution2(id, C, phase)`, or the older `Registry.as<...>(...).registerWorkbenchContribution(C, phase)`: the call's name, else undefined (#1092). */
const vscodeCallee = (n: TS.CallExpression): string | undefined =>
  ts.isIdentifier(n.expression) && VSCODE_CALLS.has(n.expression.text) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'registerWorkbenchContribution' ? 'registerWorkbenchContribution' : undefined

/**
 * VS Code's wiring (FR10620 to FR10626). `registerSingleton(IFoo, Foo, ...)`, where `IFoo` is made by `createDecorator<IFoo>('foo')`, makes `Foo`
 * `registered_as` `IFoo` (the interface of that name, else the identifier), rule vscode_singleton. `registerAction2(C)` or `registerAction2(class extends
 * Action2 { ... })`, whose constructor calls `super({ id })` with a string the type checker knows, makes the command `id` expose the class's `run`, rule
 * vscode_action2; an id or a `run` it cannot read is an unresolved `exposes`.
 */
// `new SyncDescriptor(Foo, ...)` stands for `Foo`; the id and `run` are the nearest ones up the `extends` chain (FR10660 to FR10663).
function indexVscode(progress: () => void): void {
  const stringOf = (e: TS.Expression | undefined): string | undefined => {
    if (!e) return undefined
    if (ts.isStringLiteralLike(e)) return e.text
    const t = checker.getTypeAtLocation(e)
    return t.isStringLiteral() ? t.value : undefined
  }
  const declsOf = (e: TS.Expression): TS.Declaration[] => {
    let sym = checker.getSymbolAtLocation(e)
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
    return sym?.declarations ?? []
  }
  for (const node of routeSites) {
    const callee = ts.isCallExpression(node) ? vscodeCallee(node) : undefined
    if (!ts.isCallExpression(node) || !callee) continue
    progress()
    const sf = node.getSourceFile(), file = rel(sf.fileName)
    use(projectOf.get(file)!)
    globalSites.get(file)!.push(node.pos)
    const site = { path: file, range: range(sf, node.getStart(sf), node.getEnd()) }, facts = routeFacts.get(file) ?? routeFacts.set(file, []).get(file)!
    const [first, secondArg] = node.arguments
    const second = secondArg && ts.isNewExpression(secondArg) && ts.isIdentifier(secondArg.expression) && secondArg.expression.text === 'SyncDescriptor' && secondArg.arguments?.[0] ? secondArg.arguments[0] : secondArg
    if (callee === 'registerWorkbenchContribution2' || callee === 'registerWorkbenchContribution') {
      // The class is the first argument of the old form and the second of the new one, which starts with an id.
      const classArg = callee === 'registerWorkbenchContribution' ? first : secondArg, phaseArg = node.arguments[callee === 'registerWorkbenchContribution' ? 1 : 2]
      const impl = classArg && (ts.isIdentifier(classArg) || ts.isPropertyAccessExpression(classArg)) ? resolveCall(classArg) : undefined
      const implId = impl?.resolution === 'resolved' && impl.target && 'symbol' in impl.target ? impl.target.symbol : undefined
      if (!implId) continue
      const cname = classArg!.getText(sf), id = (callee === 'registerWorkbenchContribution2' ? stringOf(first) : undefined) ?? cname
      const name = `contribution ${id}`, local = `fw#endpoint#${name}`
      if (!declaredEndpoints.has(local)) { declaredEndpoints.add(local); symbolsByFile.get(file)!.push({ local_id: local, path: file, kind: 'endpoint', name: id, qualified_name: name, range: site.range, signature: null }) }
      const phase = phaseArg?.getText(sf).replace(/^.*\./, '')
      facts.push({ type: 'registered_as', origin: 'framework_adapter', source: { symbol: implId }, site, resolution: 'resolved', target: { symbol: local }, detail: { rule: 'vscode_contribution', ...(phase ? { phase } : {}) } })
      continue
    }
    if (callee === 'registerSingleton') {
      if (!first || !second || !ts.isIdentifier(first)) continue
      const service = declsOf(first), made = service.find((d) => ts.isVariableDeclaration(d) && d.initializer && ts.isCallExpression(d.initializer) && ts.isIdentifier(d.initializer.expression) && d.initializer.expression.text === 'createDecorator')
      if (!made) continue
      const target = [...service.filter((d) => ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d)), made].map((d) => declLocal.get(keyOf(d))).find(Boolean)
      const impl = ts.isIdentifier(second) || ts.isPropertyAccessExpression(second) ? resolveCall(second) : undefined
      const implId = impl?.resolution === 'resolved' && impl.target && 'symbol' in impl.target ? impl.target.symbol : undefined
      if (!target) continue
      if (!implId) { facts.push({ type: 'registered_as', origin: 'framework_adapter', source: { symbol: target }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'vscode_singleton', why: 'the implementation is not a class name' } }); continue }
      facts.push({ type: 'registered_as', origin: 'framework_adapter', source: { symbol: implId }, site, resolution: 'resolved', target: { symbol: target }, detail: { rule: 'vscode_singleton' } })
      continue
    }
    const cls = first && (ts.isClassExpression(first) ? first : ts.isIdentifier(first) ? declsOf(first).find(ts.isClassDeclaration) : undefined)
    if (!cls) continue
    // The class and its ancestors, nearest first (a cycle or an unresolved base ends the chain).
    const chain: TS.ClassLikeDeclaration[] = []
    for (let c: TS.ClassLikeDeclaration | undefined = cls; c && !chain.includes(c) && chain.length < 20;) {
      chain.push(c)
      const base: TS.Expression | undefined = c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression
      c = base ? declsOf(base).find(ts.isClassDeclaration) : undefined
    }
    let id: string | undefined
    for (const c of chain) {
      const csf = c.getSourceFile()
      const find = (n: TS.Node): void => {
        if (id === undefined && ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
          const prop = n.arguments[0].properties.find((x) => (ts.isPropertyAssignment(x) || ts.isShorthandPropertyAssignment(x)) && x.name.getText(csf) === 'id')
          id = prop && (ts.isPropertyAssignment(prop) ? stringOf(prop.initializer) : ts.isShorthandPropertyAssignment(prop) ? stringOf(prop.name) : undefined)
        } else ts.forEachChild(n, find)
      }
      const ctor = c.members.find(ts.isConstructorDeclaration)
      if (ctor) find(ctor)
      if (id !== undefined) break
    }
    const runOf = (c: TS.ClassLikeDeclaration) => c.members.find((m): m is TS.MethodDeclaration => ts.isMethodDeclaration(m) && !!m.body && m.name.getText(c.getSourceFile()) === 'run')
    const run = chain.map(runOf).find(Boolean)
    let handler = run && declLocal.get(keyOf(run))
    // A method of an inline class is no symbol yet: it becomes a function named by its class, as an inline route handler does.
    if (run && !handler && run.parent === cls) {
      const name = `${cls.name?.text ?? 'registerAction2(class)'}.run`, qualified = `${noExt(file)}:${name}`
      handler = unique(`${file}#function#${qualified}`)
      declLocal.set(keyOf(run), handler)
      symbolsByFile.get(file)!.push({ local_id: handler, path: file, kind: 'function', name, qualified_name: qualified, range: range(sf, run.getStart(sf), run.getEnd()), signature: signatureOf('run', run as unknown as TS.ArrowFunction) })
    }
    const fail = (why: string) => { if (handler) facts.push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: handler }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'vscode_action2', why } }) }
    if (!handler) continue
    if (!id) { fail('the action id is not a string the rules can read from its constructor'); continue }
    const name = `command ${id}`, local = `fw#endpoint#${name}`
    if (!declaredEndpoints.has(local)) { declaredEndpoints.add(local); symbolsByFile.get(file)!.push({ local_id: local, path: file, kind: 'endpoint', name: id, qualified_name: name, range: site.range, signature: null }) }
    facts.push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: local }, site, resolution: 'resolved', target: { symbol: handler }, detail: { rule: 'vscode_action2' } })
  }
}

const GRAPHQL_ROOTS = new Set(['Query', 'Mutation', 'Subscription'])
/** Text every property keyed by a GraphQL root holds: the name, whole and maybe quoted, then trivia and the colon (or a comment's slash); a superset, so a file without it has none (#687). */
const GRAPHQL_KEY = /(?<![\p{L}\p{M}_$\\\u200c\u200d])(?:Query|Mutation|Subscription)['"]?\s*[:/]/u
const keyName = (n: TS.PropertyName, sf: TS.SourceFile) => n.getText(sf).replace(/^['"]|['"]$/g, '')

/**
 * GraphQL resolver maps (FR402): each function of a `Query`, `Mutation` or `Subscription` object in an object literal is the resolver of the
 * root field it is keyed by, so an endpoint `graphql <Root>.<field>` exposes it, rule graphql_resolver_map. An inline function becomes a
 * function symbol named by the keys down to it, as an inline route handler does; a named one is the function its name resolves to.
 */
// shortcut: shorthand properties and `{ resolve }` objects are not read; add them when a repository relies on them.
function indexResolvers(progress: () => void): void {
  for (const root of resolverRoots) {
    progress()
    const sf = root.getSourceFile(), file = rel(sf.fileName)
    use(projectOf.get(file)!)
    const keys: string[] = []
    for (let n: TS.Node = root; !ts.isSourceFile(n); n = n.parent) {
      if (ts.isPropertyAssignment(n)) keys.unshift(keyName(n.name, sf))
      else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) { keys.unshift(n.name.text); break }
    }
    for (const m of (root.initializer as TS.ObjectLiteralExpression).properties) {
      if (!m.name || !(ts.isMethodDeclaration(m) || ts.isPropertyAssignment(m))) continue
      const field = keyName(m.name, sf), fn = ts.isMethodDeclaration(m) ? m : m.initializer
      let handler = declLocal.get(keyOf(fn))
      if (!handler && (ts.isMethodDeclaration(fn) || isFunctionLike(fn))) {
        const qualified = `${noExt(file)}:${[...keys, field].join('.')}`, r = range(sf, fn.getStart(sf), fn.getEnd())
        handler = unique(`${file}#function#${qualified}`)
        declLocal.set(keyOf(fn), handler)
        symbolsByFile.get(file)!.push({ local_id: handler, path: file, kind: 'function', name: field, qualified_name: qualified, range: r, signature: signatureOf(field, fn as TS.ArrowFunction) })
      } else if (!handler && (ts.isIdentifier(fn) || ts.isPropertyAccessExpression(fn))) {
        const named = resolveCall(fn)
        if (named.resolution === 'resolved' && named.target && 'symbol' in named.target) handler = named.target.symbol
      }
      if (!handler) continue
      const name = `graphql ${keyName(root.name, sf)}.${field}`, id = unique(`${file}#resolver#${name}`), site = { path: file, range: range(sf, m.getStart(sf), m.getEnd()) }
      symbolsByFile.get(file)!.push({ local_id: id, path: file, kind: 'endpoint', name: name.slice('graphql '.length), qualified_name: name, range: site.range, signature: null })
      const facts = routeFacts.get(file) ?? routeFacts.set(file, []).get(file)!
      facts.push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: handler }, detail: { rule: 'graphql_resolver_map' } })
    }
  }
}

/** The text of a `gql` or `graphql` tagged template, each substitution blanked so offsets stay those of the source, and where it starts. */
function graphqlTemplate(node: TS.TaggedTemplateExpression, sf: TS.SourceFile): { text: string; at: number } | undefined {
  const tag = ts.isIdentifier(node.tag) ? node.tag.text : ts.isPropertyAccessExpression(node.tag) ? node.tag.name.text : ''
  if (tag !== 'gql' && tag !== 'graphql') return undefined
  const t = node.template, at = t.getStart(sf) + 1
  let text = sf.text.slice(at, t.getEnd() - 1)
  if (ts.isTemplateExpression(t)) for (const span of t.templateSpans) {
    const from = span.expression.getFullStart() - 2 - at, to = span.literal.getStart(sf) + 1 - at
    text = text.slice(0, from) + ' '.repeat(to - from) + text.slice(to)
  }
  return { text, at }
}

function owner(node: TS.Node): string | undefined {
  // Every ancestor is in the node's file: its name is looked up once, not once per ancestor (keyOf walks up to the source file each time).
  const file = node.getSourceFile().fileName
  for (let c = node, n: TS.Node | undefined = node.parent; n; c = n, n = n.parent) {
    const local = declLocal.get(`${file}|${n.pos}|${n.end}|${n.kind}`)
    // A parameter property's type and decorators belong to the class. Its default expression runs in the constructor.
    if (ts.isParameter(n) && ts.isConstructorDeclaration(n.parent) && n.initializer !== c && ts.isParameterPropertyDeclaration(n, n.parent)) {
      const cls = declLocal.get(keyOf(n.parent.parent))
      if (cls) return cls
    }
    // A property's declared type and decorators are its class's, as before it was a symbol (#182); only its initializer is its own.
    if (local?.startsWith(`${rel(n.getSourceFile().fileName)}#property#`) && !(ts.isPropertyDeclaration(n) && n.initializer === c)) continue
    // A component's top-level variables are locals of the setup its component runs, so what their initializers call the component calls (FR2281).
    if (local?.startsWith(`${rel(n.getSourceFile().fileName)}#variable#`) && sfcs.has(n.getSourceFile().fileName)) continue
    if (local) return local
  }
  return undefined
}

function classify(callee: TS.Expression): string {
  if (ts.isElementAccessExpression(callee) && !ts.isStringLiteralLike(callee.argumentExpression)) return 'dynamic_element_access'
  // A call through a name imported from a module that does not resolve is blamed on the missing package, or on the broken import.
  let root: TS.Expression = callee
  while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root) || ts.isElementAccessExpression(root)) root = root.expression
  const missing = ts.isIdentifier(root) ? unresolvedImport(root) : undefined
  if (missing !== undefined) return missing.startsWith('.') || missing.startsWith('/') ? 'import_unresolved' : 'dependency_missing'
  if (ts.isPropertyAccessExpression(callee)) {
    if (ts.isCallExpression(callee.expression)) return 'chained_callee'
    return checker.getTypeAtLocation(callee.expression).flags & ts.TypeFlags.Any ? 'untyped_receiver' : 'outside_capability'
  }
  return ts.isIdentifier(callee) ? 'unknown_name' : 'outside_capability'
}

function resolveCall(callee: TS.Expression, localCaller = false): { resolution: string; target?: Ref; reason?: string; candidates?: string[] } {
  const expression = unwrap(callee)!
  if (ts.isMetaProperty(expression) && expression.keywordToken === ts.SyntaxKind.NewKeyword) return { resolution: 'unresolved', reason: 'outside_capability' }
  if (ts.isElementAccessExpression(callee) && !ts.isStringLiteralLike(callee.argumentExpression)) return { resolution: 'unresolved', reason: 'dynamic_element_access' }
  const nameNode = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) ? callee.argumentExpression : callee
  let sym = checker.getSymbolAtLocation(nameNode)
  if (sym && sym.flags & ts.SymbolFlags.Alias) {
    try { sym = checker.getAliasedSymbol(sym) } catch { /* keep the alias */ }
  }
  let decls = sym?.declarations ?? []
  if (!sym || !decls.length) return { resolution: 'unresolved', reason: classify(callee) }
  if (ts.isPropertyAccessExpression(callee)) decls = operandMembers(callee, decls) ?? decls
  const member = boundMember(sym.valueDeclaration)
  if (member) return { resolution: 'resolved', target: { symbol: member } }
  const first = decls[0]!
  if (!inWorkspace(first.getSourceFile().fileName)) {
    return { resolution: 'resolved_external', target: externalRef(sym, first) }
  }
  const targets = new Set<string>()
  for (const d of decls) {
    // A returned shorthand property points at its value, not the function containing the object.
    if (ts.isShorthandPropertyAssignment(d)) {
      const value = aliased(checker.getShorthandAssignmentValueSymbol(d))
      for (const declaration of value?.declarations ?? []) {
        const local = declLocal.get(keyOf(declaration))
        if (local) targets.add(local)
      }
      continue
    }
    for (let n: TS.Node | undefined = d; n; n = n.parent) {
      const local = declLocal.get(keyOf(n))
      if (!local) continue
      // Calling a captured parameter or variable does not call the function that declared it.
      const binding = ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isBindingElement(d)
      if (n === d || !(localFunctions.has(local) || (localCaller && binding))) targets.add(local)
      break
    }
  }
  const list = [...targets]
  if (list.length === 1) return { resolution: 'resolved', target: { symbol: list[0]! } }
  if (list.length > 1) return { resolution: 'ambiguous', reason: 'outside_capability', candidates: list.sort() }
  return { resolution: 'unresolved', reason: 'outside_capability' }
}

const calleeName = (e: TS.Expression) => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : '')
const aliased = (sym: TS.Symbol | undefined) => {
  if (sym && sym.flags & ts.SymbolFlags.Alias) { try { return checker.getAliasedSymbol(sym) } catch { /* keep the alias */ } }
  return sym
}
type Resolution = { resolution: string; target?: Ref; reason?: string; detail?: Record<string, string> }

/** The local or external symbol a declaration names, as a resolved target. */
function targetOf(sym: TS.Symbol, decl: TS.Declaration): Resolution {
  if (!inWorkspace(decl.getSourceFile().fileName)) return { resolution: 'resolved_external', target: externalRef(sym, decl) }
  const local = declLocal.get(keyOf(decl))
  return local ? { resolution: 'resolved', target: { symbol: local } } : { resolution: 'unresolved', reason: 'outside_capability' }
}

/** A context: an expression whose value comes from `createContext(...)`. */
function contextOf(expr: TS.Expression): Resolution | undefined {
  const sym = aliased(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr))
  const decl = sym?.declarations?.[0]
  if (!sym || !decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isCallExpression(decl.initializer) || calleeName(decl.initializer.expression) !== 'createContext') return undefined
  return targetOf(sym, decl)
}

/** The component behind `lazy(() => import('./Module'))`: that module's default export. */
function lazyComponent(tag: TS.Expression): Resolution | undefined {
  const decl = aliased(checker.getSymbolAtLocation(tag))?.declarations?.[0]
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isCallExpression(decl.initializer) || calleeName(decl.initializer.expression) !== 'lazy') return undefined
  let spec: TS.StringLiteral | undefined
  const find = (n: TS.Node): void => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) spec = n.arguments[0]
    else ts.forEachChild(n, find)
  }
  if (decl.initializer.arguments[0]) find(decl.initializer.arguments[0])
  if (!spec) return undefined
  const mod = checker.getSymbolAtLocation(spec)
  if (!mod) return { resolution: 'unresolved', reason: spec.text.startsWith('.') ? 'import_unresolved' : 'dependency_missing' }
  const def = aliased(checker.getExportsOfModule(mod).find((e) => e.escapedName === 'default'))
  const target = def?.declarations?.[0]
  return def && target ? targetOf(def, target) : { resolution: 'unresolved', reason: 'outside_capability' }
}

/**
 * The declaration a literal `import('./x')` hands on (#987): `.then((m) => m.X)` takes export X, `.then((m) => m.default)` or a bare
 * `import()` consumed by a router (`loadComponent: () => import('./x')`) takes the default export, when it is a class.
 */
function lazyExport(call: TS.CallExpression): TS.Declaration | undefined {
  const mod = checker.getSymbolAtLocation(call.arguments[0]!)
  if (!mod) return undefined
  let name = 'default'
  const then = ts.isPropertyAccessExpression(call.parent) && call.parent.name.text === 'then' && ts.isCallExpression(call.parent.parent) ? call.parent.parent.arguments[0] : undefined
  if (then) {
    let body: TS.Node | undefined = ts.isArrowFunction(then) || ts.isFunctionExpression(then) ? then.body : undefined
    while (body && ts.isParenthesizedExpression(body)) body = body.expression
    if (body && ts.isBlock(body)) body = body.statements.length === 1 && ts.isReturnStatement(body.statements[0]!) ? body.statements[0].expression : undefined
    if (!body || !ts.isPropertyAccessExpression(body)) return undefined
    name = body.name.text
  }
  const exp = aliased(checker.getExportsOfModule(mod).find((e) => e.escapedName === name))
  const decl = exp?.declarations?.find(ts.isClassDeclaration) ?? exp?.declarations?.find((d) => ts.isFunctionDeclaration(d))
  return decl
}

/**
 * React (FR078): what a JSX element means. A lowercase tag is a DOM element and says nothing. `<C.Provider>` provides context C and
 * `<C.Consumer>` reads it; `<C>` whose value comes from createContext provides it, as React 19 allows. Any other tag renders the component
 * it names, through `lazy(() => import(...))` to that module's default export; the props it passes are listed.
 */
function jsxFact(node: TS.JsxOpeningElement | TS.JsxSelfClosingElement): Record<string, unknown> | undefined {
  const tag = node.tagName
  if (ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)) return undefined
  if (!ts.isIdentifier(tag) && !ts.isPropertyAccessExpression(tag)) return undefined
  if (ts.isPropertyAccessExpression(tag) && (tag.name.text === 'Provider' || tag.name.text === 'Consumer')) {
    const context = contextOf(tag.expression)
    if (context) return { type: tag.name.text === 'Provider' ? 'provides_context' : 'uses_context', ...context, detail: { rule: tag.name.text } }
  }
  const direct = contextOf(tag)
  if (direct) return { type: 'provides_context', ...direct, detail: { rule: 'Provider' } }
  const props = node.attributes.properties.flatMap((a) => (ts.isJsxAttribute(a) ? [a.name.getText()] : [])).sort().join(',')
  const lazy = lazyComponent(tag)
  const r = lazy ?? resolveCall(tag)
  return { type: 'renders', ...r, detail: { rule: lazy ? 'lazy' : 'jsx', ...(props ? { props } : {}) } }
}

/** React (FR078): a call to a hook. `useContext(C)` reads context C; any other `use…` call uses that hook. */
function hookFact(call: TS.CallExpression): Record<string, unknown> | undefined {
  const name = calleeName(call.expression)
  if (!/^use[A-Z0-9]/.test(name)) return undefined
  if (name === 'useContext') {
    const context = call.arguments[0] ? contextOf(call.arguments[0]) : undefined
    return { type: 'uses_context', ...(context ?? { resolution: 'unresolved', reason: 'outside_capability' }), detail: { rule: 'useContext' } }
  }
  return { type: 'uses_hook', ...resolveCall(call.expression), detail: { rule: 'hook' } }
}

/** A test's `mount(App)` or `render(App)` from a component test library renders the component it is given, so find_tests reaches through it (FR2283). */
const MOUNTS: Record<string, string[]> = { '@vue/test-utils': ['mount', 'shallowMount'], '@testing-library/vue': ['render'], '@testing-library/svelte': ['render'], svelte: ['mount', 'hydrate'] }
function mountFact(call: TS.CallExpression): Record<string, unknown> | undefined {
  const callee = importedCallee(call.expression), arg = call.arguments[0]
  if (!callee || !Object.hasOwn(MOUNTS, callee.module) || !MOUNTS[callee.module]!.includes(callee.name) || !arg || !ts.isIdentifier(arg)) return undefined
  const r = resolveCall(arg)
  return r.target && 'symbol' in r.target && components.has(r.target.symbol) ? { type: 'renders', ...r, detail: { rule: 'mount' } } : undefined
}

// Only expressions that declare bindings need a scope check. Their synthetic source has a null
// at each nested tag and no imports or libraries, so every visible declaration belongs to the template.
const astroScopes = new WeakMap<TemplateScope['expression'], { source: TS.SourceFile; checker: TS.TypeChecker }>()
function astroTemplateLocal(name: string, scope: TemplateScope | undefined) {
  for (let at = scope; at; at = at.outer) {
    const { expression, offset } = at
    if (!/=>|\b(?:function|const|let|var|class|catch)\b/.test(expression.text)) continue
    let model = astroScopes.get(expression)
    if (!model) {
      const file = 'astro-expression.ts', source = ts.createSourceFile(file, '(' + expression.text + ')', ts.ScriptTarget.Latest, true)
      const options = { noLib: true, noResolve: true }, host = ts.createCompilerHost(options)
      host.getSourceFile = n => n === file ? source : undefined
      const program = ts.createProgram([file], options, host)
      model = { source, checker: program.getTypeChecker() }
      astroScopes.set(expression, model)
    }
    let node: TS.Node = model.source
    for (;;) {
      const next = ts.forEachChild(node, child => child.pos <= offset + 1 && child.end > offset + 1 ? child : undefined)
      if (!next) break
      node = next
    }
    if (model.checker.getSymbolsInScope(node, ts.SymbolFlags.Value).some(s => s.name === name && s.declarations?.length)) return true
  }
  return false
}

function astroRender(tag: string, bindings: Map<string, TS.Identifier>, scope?: TemplateScope) {
  const [name, ...members] = tag.split('.')
  let id = bindings.get(name!)
  const unresolved = (reason: string, why: string) => ({ resolution: 'unresolved', reason, detail: { rule: 'astro_template', why } })
  if (astroTemplateLocal(name!, scope)) return unresolved('outside_capability', 'template_local')
  if (!id) return unresolved('unknown_name', 'unbound_component')
  const seen = new Set<TS.Identifier>()
  while (ts.isVariableDeclaration(id.parent) && ts.isVariableDeclarationList(id.parent.parent) && (id.parent.parent.flags & ts.NodeFlags.Const)) {
    const init = id.parent.initializer && unwrap(id.parent.initializer)
    if (!init || !ts.isIdentifier(init) || seen.has(id)) break
    seen.add(id)
    const next = bindings.get(init.text)
    if (!next) break
    id = next
  }
  if (!(ts.isImportClause(id.parent) || ts.isImportSpecifier(id.parent) || ts.isNamespaceImport(id.parent))) return unresolved('outside_capability', 'dynamic_component')
  if (!members.length) return { ...resolveCall(id), detail: { rule: 'astro_template' } }
  let symbol = aliased(checker.getSymbolAtLocation(id))
  for (const member of members) {
    if (!symbol || !(symbol.flags & ts.SymbolFlags.Module)) return unresolved('outside_capability', 'dynamic_component')
    symbol = aliased(checker.getExportsOfModule(symbol).find(s => s.name === member))
  }
  const decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0]
  const target = decl && (declLocal.get(keyOf(decl)) ?? (ts.isExportAssignment(decl) ? declLocal.get(keyOf(decl.getSourceFile())) : undefined))
  return target ? { resolution: 'resolved', target: { symbol: target }, detail: { rule: 'astro_template' } } : unresolved('unknown_name', 'unbound_component')
}

const VUE_BUILT_INS = new Set(['Component', 'Transition', 'TransitionGroup', 'KeepAlive', 'Teleport', 'Suspense', 'Slot', 'Template'])
/**
 * A component's template (FR2283): a tag naming a component is a `renders` from the component, resolved through the script binding of its
 * name (PascalCase, or a Vue kebab-case tag as Vue matches it); a Vue tag no script binds, a global registration or an auto-import, is
 * unresolved and never matched by name. A name an expression uses that a script binds, or an Options API method, is a reference (`ref`);
 * a Svelte `$store` is a reference to its store.
 */
// shortcut: a Vue kebab-case tag nothing binds is taken for a component, as Vue takes it, not a custom element; read isCustomElement if a repository needs it.
function templateFacts(sf: TS.SourceFile, sfc: Sfc & { framework: Framework; text: string }, p: string, ref: (target: string, start: number, end: number) => void): Array<Record<string, unknown>> {
  const component = declLocal.get(keyOf(sf))!, bindings = new Map<string, TS.Identifier>(), methods = new Map<string, string>()
  const bind = (n: TS.Node | undefined): void => {
    if (n && ts.isIdentifier(n)) bindings.set(n.text, n)
    else if (n && (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n))) for (const e of n.elements) if (!ts.isOmittedExpression(e)) bind(e.name)
  }
  for (const s of sf.statements) {
    const named = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : undefined
    if (ts.isImportDeclaration(s)) { bind(s.importClause?.name); if (named && ts.isNamespaceImport(named)) bind(named.name); else for (const e of named?.elements ?? []) bind(e.name) }
    else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) bind(d.name)
    else if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) bind(s.name)
  }
  const options = optionsOf(sf), m = options && stringProp(options, 'methods')?.value
  if (m && ts.isObjectLiteralExpression(m)) for (const x of m.properties) { const local = declLocal.get(keyOf(x)); if (local && x.name) methods.set(x.name.getText(sf), local) }
  const resolve = (name: string): Resolution | undefined => (bindings.has(name) ? resolveCall(bindings.get(name)!) : methods.has(name) ? { resolution: 'resolved', target: { symbol: methods.get(name)! } } : undefined)
  const out: Array<Record<string, unknown>> = [], rule = `${sfc.framework}_template`
  for (const u of templateUses(sfc.text, sfc, sfc.framework)) {
    if ('tag' in u) {
      if (sfc.framework === 'astro') {
        out.push({ type: 'renders', origin: 'framework_adapter', source: { symbol: component }, site: { path: p, range: range(sf, u.start, u.end) }, ...astroRender(u.tag, bindings, u.scope) })
        continue
      }
      const pascal = u.tag.replace(/(?:^|-)(\w)/g, (_, c: string) => c.toUpperCase())
      if (sfc.framework === 'svelte' ? !/^[A-Z]\w*$/.test(u.tag) : !(/^[A-Z]/.test(u.tag) || u.tag.includes('-')) || VUE_BUILT_INS.has(pascal)) continue
      const id = bindings.get(u.tag) ?? bindings.get(pascal)
      const r = id ? resolveCall(id) : { resolution: 'unresolved', reason: 'unknown_name' }
      out.push({ type: 'renders', origin: 'framework_adapter', source: { symbol: component }, site: { path: p, range: range(sf, u.start, u.end) }, ...r, detail: { rule, ...(id || sfc.framework === 'svelte' ? {} : { why: 'global_or_auto_import' }) } })
      continue
    }
    const expr = ts.createSourceFile('template.ts', u.expr, ts.ScriptTarget.Latest, true)
    const walk = (n: TS.Node): void => {
      const at = n.parent as { name?: TS.Node; label?: TS.Node } | undefined
      if (ts.isIdentifier(n) && at && ((at.name !== n || ts.isShorthandPropertyAssignment(n.parent)) && at.label !== n)) {
        const name = !bindings.has(n.text) && sfc.framework === 'svelte' && n.text.startsWith('$') ? n.text.slice(1) : n.text
        const r = resolve(name)
        if (r?.resolution === 'resolved' && r.target && 'symbol' in r.target && r.target.symbol !== component) ref(r.target.symbol, u.start + n.getStart(expr), u.start + n.getEnd())
      }
      ts.forEachChild(n, walk)
    }
    walk(expr)
  }
  return out
}

const BUILTINS = new Set(builtinModules)

/** Whether a tsconfig `paths` key, exact or with one `*`, matches a specifier. */
const mapsName = (paths: TS.MapLike<string[]> | undefined, spec: string) => Object.keys(paths ?? {}).some((k) => {
  const star = k.indexOf('*')
  return star < 0 ? k === spec : spec.length >= k.length - 1 && spec.startsWith(k.slice(0, star)) && spec.endsWith(k.slice(star + 1))
})

/** Exact identifier anchors for imports and re-exports, including their local aliases. */
function importBindings(node: TS.Node, specifier: TS.Node, sf: TS.SourceFile): string | undefined {
  // A pair without a declaration key names the module that this import assertion targets.
  const anchors: Array<[number, number, string?]> = ts.isStringLiteralLike(specifier)
    ? [[bytesAt(sf, specifier.getStart(sf)), bytesAt(sf, specifier.end)]] : []
  function bind(name: TS.Node, symbolAt: TS.Node = name) {
    const sym = aliased(checker.getSymbolAtLocation(symbolAt))
    const keys = new Set(sym?.declarations?.map(d => declarationKeys.get(declLocal.get(keyOf(d)) ?? '')).filter(Boolean))
    if (keys.size !== 1) return
    const key = [...keys][0]!
    anchors.push([bytesAt(sf, name.getStart(sf)), bytesAt(sf, name.end), key])
  }
  const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
  if (clause?.name) bind(clause.name)
  const bindings = clause?.namedBindings ?? (ts.isExportDeclaration(node) ? node.exportClause : undefined)
  if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
    for (const e of bindings.elements) {
      if (e.propertyName) bind(e.propertyName, e.name)
      bind(e.name)
    }
  } else if (bindings) bind(bindings.name)
  return anchors.length ? JSON.stringify(anchors) : undefined
}

/** Whether an import by a workspace member's name was read from the manifests, because no installed copy of the member is reachable from the importing file (#712). */
function fromManifest(spec: TS.Node | undefined, p: string): boolean {
  if (!spec || !ts.isStringLiteralLike(spec) || spec.text.startsWith('.')) return false
  const parts = spec.text.split('/'), name = members.has(parts[0]!) ? parts[0]! : members.has(`${parts[0]}/${parts[1]}`) ? `${parts[0]}/${parts[1]}` : undefined
  return name !== undefined && !installed(path.posix.dirname(p), name)
}

/** The packages the nearest package.json above a file declares, by directory (#1285). */
const declaredAt = new Map<string, Set<string>>()
function declaredNear(p: string): Set<string> {
  const dir = path.posix.dirname(p)
  let found = declaredAt.get(dir)
  if (!found) {
    const manifest = dir === '.' ? 'package.json' : `${dir}/package.json`
    const json = files.some((f) => f.path === manifest) ? readJson(path.join(workspace, manifest)) : undefined
    found = json ? new Set(Object.keys({ ...json.dependencies, ...json.devDependencies, ...json.peerDependencies, ...json.optionalDependencies })) : dir === '.' ? new Set<string>() : declaredNear(dir)
    declaredAt.set(dir, found)
  }
  return found
}
/** A bare specifier no install answers, read as the external package the nearest package.json declares, unless a workspace member or a tsconfig paths or baseUrl entry could name it (#1285). */
function declaredPackage(spec: string, p: string, options: TS.CompilerOptions): Resolution | undefined {
  if (!/^[a-zA-Z@]/.test(spec)) return undefined
  const parts = spec.split('/'), name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
  // shortcut: a baseUrl matches when a listed file or directory under it has the package's name; read the compiler's lookups if that misleads.
  const base = options.baseUrl ? rel(path.join(options.baseUrl, name)) : undefined
  if (members.has(name) || mapsName(options.paths, spec) || (base && files.some((f) => f.path === base || noExt(f.path) === base || f.path.startsWith(`${base}/`))) || !declaredNear(p).has(name)) return undefined
  return { resolution: 'resolved_external', target: { external: { module: spec, name: '*' } }, detail: { package_specifier: spec } }
}

/** What an import specifier names: a Node.js built-in (FR093), a file this adapter indexes, a package, or why none of them. */
function importTarget(spec: string, p: string, sf: TS.SourceFile, project: Project): Resolution {
  const own = resolverFor(sf.fileName, program!.getCompilerOptions(), project.byName)
  const resolve = () => resolveModule(spec, sf.fileName, own.options, project.host, own.cache)
  // A built-in, unless an explicit tsconfig paths entry maps its name to a repository file, which tsc and editors then read.
  if (spec.startsWith('node:') || BUILTINS.has(spec)) {
    const mapped = mapsName(own.options.paths, spec) ? resolve() : undefined
    if (!mapped || !inWorkspace(mapped.resolvedFileName)) return { resolution: 'resolved_external', target: { external: { module: `node:${spec.replace(/^node:/, '')}`, name: '*' } } }
  }
  // shortcut: the adapter sees only the files it was given, so a JSON file that does not exist is also not_indexed; ask the core for the inventory if that matters.
  if (spec.startsWith('.') && spec.endsWith('.json')) {
    const file = path.posix.join(path.posix.dirname(p), spec)
    return files.some((f) => f.path === file) ? { resolution: 'resolved', target: { file } } : { resolution: 'unresolved', reason: 'not_indexed' }
  }
  const resolved = resolve()
  if (!resolved) return declaredPackage(spec, p, own.options) ?? { resolution: 'unresolved', reason: 'import_unresolved' }
  const file = rel(resolved.resolvedFileName)
  // A file in the repository is never external: indexed, or not_indexed.
  if (inWorkspace(resolved.resolvedFileName)) return files.some((f) => f.path === file) ? { resolution: 'resolved', target: { file } } : { resolution: 'unresolved', reason: 'not_indexed' }
  return { resolution: 'resolved_external', target: { external: { module: spec, name: '*' } } }
}

/**
 * A file's facts as JSON text, but for those passes over every file give it (its symbolsByFile, its routeFacts), which `ok` says it takes:
 * a cold index that releases each program analyses its files before those passes end, and adds them when the host asks (#1303).
 */
type FileFacts = { ok: boolean; symbols: string[]; relationships: string[]; file_results: string[]; diagnostics: string[] }
/** Each file's facts by path, worked out as its program was read, in a cold index that releases each program (#1303). */
const analysed = new Map<string, FileFacts>()
function analyze(paths: string[]) {
  if (!projects.length) buildProjects()
  // A file is analysed whole: one read with blank bodies, which the index expected to keep its facts, is parsed again. The second request
  // that holds such a file parses every one whole, so a whole rebuild makes two new checkers, not one a request (#1144).
  const mine = paths.map((p) => path.join(workspace, p))
  if (!analysed.size) parseWholly(mine.some((f) => blankedFiles.has(f)) && ++blankRequests > 1 ? [...blankedFiles.keys()] : mine)
  // Each file's facts become JSON text once the file is read, so a batch holds its reply and not every fact object of its files as well (#32).
  const json = { symbols: [] as string[], relationships: [] as string[], file_results: [] as string[], diagnostics: [] as string[] }
  for (const p of paths) {
    const facts = analysed.get(p) ?? analyzeFile(p)
    if (facts.ok) for (const f of symbolsByFile.get(p) ?? []) json.symbols.push(JSON.stringify(f))
    json.symbols.push(...facts.symbols)
    json.relationships.push(...facts.relationships)
    if (facts.ok) for (const f of routeFacts.get(p) ?? []) json.relationships.push(JSON.stringify(f))
    json.file_results.push(...facts.file_results)
    json.diagnostics.push(...facts.diagnostics)
  }
  // The result as pieces of JSON text, in order, so it is written a part at a time and never held as one string and its bytes.
  const pieces: string[] = []
  for (const [name, items] of Object.entries(json)) {
    pieces.push(`${pieces.length ? '],' : '{'}"${name}":[`)
    items.forEach((x, i) => pieces.push(i ? `,${x}` : x))
  }
  pieces.push(']}')
  return pieces
}

function analyzeFile(p: string): FileFacts {
  const symbols: unknown[] = [], relationships: unknown[] = [], file_results: unknown[] = [], diagnostics: unknown[] = []
  const text = (ok: boolean): FileFacts => ({ ok, symbols: symbols.map((f) => JSON.stringify(f)), relationships: relationships.map((f) => JSON.stringify(f)), file_results: file_results.map((f) => JSON.stringify(f)), diagnostics: diagnostics.map((f) => JSON.stringify(f)) })
  {
    const project = projectOf.get(p)
    // A released program's files were analysed as it was read (analysed); one asked again would read no program.
    if (project && !project.program) throw new Error(`${p} is in a program this index has released`)
    const sf = project?.program.getSourceFile(path.join(workspace, p))
    if (!project || !sf) {
      file_results.push({ path: p, status: 'failed', detail: 'not_in_program', capabilities: {} })
      return text(false)
    }
    use(project)
    // A component whose blocks cannot be read, whose script is in a language the checker does not read, or does not parse, goes to the syntax tier (FR2284).
    const sfc = sfcs.get(sf.fileName)
    const unread = sfc && (sfc.unread ?? (project.program.getSyntacticDiagnostics(sf).length ? 'script_syntax_error' : undefined))
    if (unread) { file_results.push({ path: p, status: 'failed', detail: unread, capabilities: {} }); return text(false) }
    let unresolvedCalls = 0, unresolvedImports = 0, graphqlUnread = 0
    const endpoints = new Set<string>(), clientEndpoints: Array<Record<string, unknown>> = []
    /** One reference per user and target (and access, for a property), cited at its first site, with every way the user uses the target and every further site (protocol 1.3). */
    const references = new Map<string, { from: string; target: Ref; site: [number, number]; more: Array<[number, number]>; uses: Set<string>; access?: string }>()
    const refer = (from: string, target: string | Ref, start: number, end: number, use: string, access?: string) => {
      // A property's reads and writes are apart, each citing every site of its access.
      const ref = typeof target === 'string' ? { symbol: target } : target
      const key = JSON.stringify([from, ref, access])
      const r = references.get(key)
      if (!r) references.set(key, { from, target: ref, site: [start, end], more: [], uses: new Set([use]), access }); else { r.more.push([start, end]); r.uses.add(use) }
    }
    const lexical = lexicalBindings(sf, p)
    const uses: Array<{ key: string; range: Range }> = []
    const visit = (node: TS.Node) => {
      if (ts.isIdentifier(node)) {
        lexical.visit(node)
        const declaration = navigationTarget(node)
        const key = declaration && navigationKeys.get(keyOf(declaration))
        if (key) uses.push({ key, range: range(sf, node.getStart(sf), node.end) })
      }
      // Every import carries its kind (FR092): import, import type, export ... from, and import() with a literal specifier.
      const kind = ts.isImportDeclaration(node) ? (node.importClause?.isTypeOnly ? 'type_only' : 'static')
        : ts.isExportDeclaration(node) ? (node.isTypeOnly ? 'type_only' : 're_export')
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic' : undefined
      const spec = kind === 'dynamic' ? (node as TS.CallExpression).arguments[0] : kind ? (node as TS.ImportDeclaration | TS.ExportDeclaration).moduleSpecifier : undefined
      if (kind && spec) {
        const r = ts.isStringLiteralLike(spec) ? importTarget(spec.text, p, sf, project) : { resolution: 'unresolved', reason: 'dynamic_specifier' }
        if (r.resolution === 'unresolved') unresolvedImports++
        const lazy = kind === 'dynamic' && ts.isStringLiteralLike(spec) ? lazyExport(node as TS.CallExpression) : undefined
        const lazyLocal = lazy && declLocal.get(keyOf(lazy))
        const lazyFrom = lazyLocal ? owner(node) ?? declLocal.get(keyOf(sf)) : undefined
        if (lazyLocal && lazyFrom && lazyFrom !== lazyLocal) refer(lazyFrom, lazyLocal, node.getStart(sf), node.getEnd(), 'value')
        const bindings = importBindings(node, spec, sf)
        relationships.push({ type: 'imports', origin: 'semantic_resolver', source: { file: p }, site: { path: p, range: range(sf, node.getStart(sf), node.getEnd()) }, ...r, detail: { kind, ...(r.detail ?? {}), ...(r.resolution === 'unresolved' && ts.isStringLiteralLike(spec) && /^[a-zA-Z@]/.test(spec.text) ? { package_specifier: spec.text } : {}), ...(bindings ? { definition_bindings: bindings } : {}), ...(r.resolution === 'resolved' && fromManifest(spec, p) ? { basis: 'workspace_manifest' } : {}) } })
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const from = owner(node) ?? declLocal.get(keyOf(sf))
        if (from) {
          const localCaller = localFunctions.has(from)
          const r = resolveCall(localCaller ? unwrap(node.expression)! : node.expression, localCaller)
          if ((ts.isNewExpression(node) || node.expression.kind === ts.SyntaxKind.SuperKeyword) && r.target && 'symbol' in r.target) {
            const cls = r.target.symbol, ctor = constructorOf.get(cls)
            if (ctor) {
              // The new expression's class identifier carries its create reference. super has no identifier to visit.
              if (node.expression.kind === ts.SyntaxKind.SuperKeyword) refer(from, cls, node.expression.getStart(sf), node.expression.getEnd(), 'create')
              r.target = { symbol: ctor }
            }
          }
          const isSelf = r.resolution === 'resolved' && 'symbol' in (r.target ?? {}) && (r.target as { symbol: string }).symbol === from
          if (!isSelf || localCaller) {
            if (r.resolution !== 'resolved' && r.resolution !== 'resolved_external') unresolvedCalls++
            // A call that does not resolve keeps the name it calls and its argument count, which find its likely targets by name.
            const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ts.isIdentifier(node.expression) ? node.expression.text : undefined
            const unbound = r.resolution === 'resolved' || r.resolution === 'resolved_external' ? {} : { detail: { ...('detail' in r ? (r.detail as Record<string, string>) : {}), ...(callee ? { callee } : {}), ...(r.reason === 'dependency_missing' ? missingImport(node.expression) : {}), arity: String(node.arguments?.length ?? 0) } }
            let expr: TS.Expression = node.expression
            while (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) expr = expr.expression
            const token = ts.isPropertyAccessExpression(expr) ? expr.name : ts.isIdentifier(expr) || expr.kind === ts.SyntaxKind.SuperKeyword ? expr : undefined
            const symbol = r.target && 'symbol' in r.target ? r.target.symbol : undefined
            const selected = symbol && overloadedSymbols.has(symbol) ? checker.getResolvedSignature(node)?.declaration : undefined
            const index = selected && declLocal.get(keyOf(selected)) === symbol ? overloadOrdinals.get(keyOf(selected)) : undefined
            const calleeToken = token ?? (index !== undefined && ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression) ? expr.argumentExpression : undefined)
            const overload = index !== undefined && calleeToken ? { index, callee: range(sf, calleeToken.getStart(sf), calleeToken.end) } : undefined
            const callDetail = { ...('detail' in r ? r.detail as Record<string, string> : {}), ...unbound.detail,
              // `super.x()` runs the base class's member, never an override of it (#804), so a walk through dispatch does not leave the member for its overrides.
              ...(r.resolution === 'resolved' && ts.isPropertyAccessExpression(expr) && expr.expression.kind === ts.SyntaxKind.SuperKeyword ? { non_virtual: 'true' } : {}),
              ...(calleeToken ? { callee_start: String(bytesAt(sf, calleeToken.getStart(sf))), callee_end: String(bytesAt(sf, calleeToken.end)) } : {}) }
            relationships.push({ type: 'calls', origin: 'semantic_resolver', source: { symbol: from }, site: { path: p, range: range(sf, node.getStart(sf), node.getEnd()) }, ...r, ...(overload ? { overload } : {}), ...(Object.keys(callDetail).length ? { detail: callDetail } : {}) })
          }
          const client = ts.isCallExpression(node) ? httpClient(node) : undefined
          if (client) {
            const r = range(sf, node.getStart(sf), node.getEnd()), local = `${p}#endpoint#${client.endpoint}`
            if (!endpoints.has(local)) { endpoints.add(local); clientEndpoints.push({ local_id: local, path: p, kind: 'endpoint', name: client.endpoint.split(' ')[1]!, qualified_name: client.endpoint, range: r, signature: null }) }
            relationships.push({ type: 'dispatches_to', origin: 'framework_adapter', source: { symbol: from }, site: { path: p, range: r }, resolution: 'resolved', target: { symbol: local }, detail: { direction: 'outbound', rule: client.rule, ...(client.prefixUnknown ? { prefix_unknown: 'true' } : {}), ...(client.absolute ? { absolute_url: 'true' } : {}) } })
          }
          if (clientRules.length && ts.isCallExpression(node)) {
            const r = range(sf, node.getStart(sf), node.getEnd()), site = { path: p, range: r }
            for (const d of declaredFacts(ts, checker, clientRules, node)) {
              if (!d.symbol) { relationships.push({ type: d.type, origin: 'framework_adapter', source: { symbol: from }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: d.rule, why: d.why! } }); continue }
              const local = `${p}#${d.symbol.kind}#${d.symbol.qualified}`
              if (!endpoints.has(local)) { endpoints.add(local); clientEndpoints.push({ local_id: local, path: p, kind: d.symbol.kind, name: d.symbol.name, qualified_name: d.symbol.qualified, range: r, signature: null }) }
              relationships.push({ type: d.type, origin: 'framework_adapter', source: { symbol: from }, site, resolution: 'resolved', target: { symbol: local }, detail: { ...(d.type === 'dispatches_to' ? { direction: 'outbound' } : {}), rule: d.rule } })
            }
          }
          const hook = ts.isCallExpression(node) ? hookFact(node) : undefined
          if (hook) relationships.push({ origin: 'framework_adapter', source: { symbol: from }, site: { path: p, range: range(sf, node.getStart(sf), node.getEnd()) }, ...hook })
          const prisma = ts.isCallExpression(node) ? prismaFact(node, p, sf) : undefined
          if (prisma) relationships.push({ source: { symbol: from }, ...prisma })
          const mounted = ts.isCallExpression(node) && components.size ? mountFact(node) : undefined
          if (mounted) relationships.push({ origin: 'framework_adapter', source: { symbol: from }, site: { path: p, range: range(sf, node.getStart(sf), node.getEnd()) }, ...mounted })
        }
      }
      const gql = ts.isTaggedTemplateExpression(node) ? graphqlTemplate(node, sf) : undefined
      if (gql) {
        // A `gql` template (FR402): an operation dispatches_to each root field it selects, rule graphql_operation; SDL declares its types and root fields.
        const from = owner(node) ?? declLocal.get(keyOf(sf))!
        let doc: ReturnType<typeof graphqlDocument> | undefined
        try { doc = graphqlDocument(gql.text, noExt(p)) } catch (e) { diagnostics.push({ level: 'warning', message: `a gql template that is no GraphQL document is not read: ${(e as Error).message}`, path: p }); graphqlUnread++ }
        for (const c of doc?.contracts ?? []) clientEndpoints.push({ local_id: `${p}#graphql-schema#${c.qualified_name}#${gql.at + c.start}`, path: p, kind: c.kind, name: c.name, qualified_name: c.qualified_name, range: range(sf, gql.at + c.start, gql.at + c.end), signature: c.signature })
        for (const o of doc?.operations ?? []) {
          const r = range(sf, gql.at + o.start, gql.at + o.end), local = `${p}#endpoint#${o.endpoint}`
          if (!endpoints.has(local)) { endpoints.add(local); clientEndpoints.push({ local_id: local, path: p, kind: 'endpoint', name: o.endpoint.slice('graphql '.length), qualified_name: o.endpoint, range: r, signature: null }) }
          relationships.push({ type: 'dispatches_to', origin: 'framework_adapter', source: { symbol: from }, site: { path: p, range: r }, resolution: 'resolved', target: { symbol: local }, detail: { direction: 'outbound', rule: 'graphql_operation' } })
        }
      }
      if (ts.isClassDeclaration(node)) relationships.push(...typeormFacts(node, p, sf))
      if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) relationships.push(...heritageFacts(node, p, sf))
      if (ts.isVariableDeclaration(node)) relationships.push(...literalFacts(node, p, sf))
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent)) {
        for (const property of contextualProperty(node.name, node.parent)) {
          const user = owner(node) ?? declLocal.get(keyOf(sf))!
          refer(user, property, node.name.getStart(sf), node.name.getEnd(), 'property_key', 'write')
        }
      }
      // A barrel's `export { x } from './y'` is a use of x by the barrel's module (#994).
      if (ts.isExportSpecifier(node) && node.parent.parent.moduleSpecifier) {
        const from = declLocal.get(keyOf(sf)), name = node.propertyName ?? node.name
        const targets = new Set((declarationsOf(aliased(checker.getSymbolAtLocation(name))) ?? []).map((d) => declLocal.get(keyOf(d))).filter((t): t is string => !!t))
        if (from && targets.size === 1) refer(from, [...targets][0]!, name.getStart(sf), name.getEnd(), 're_export')
      }
      const reference = ts.isIdentifier(node) ? referenceOf(node) : undefined
      const user = reference && (owner(node) ?? declLocal.get(keyOf(sf)))
      if (reference && user && user !== reference.target) {
        const site = reference.use === 'new_target' ? node.parent : node
        refer(user, reference.target, site.getStart(sf), site.getEnd(), reference.use, reference.access)
      }
      if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
        const key = ts.isStringLiteralLike(node)
        const local = key ? elementProperty(node) : undefined
        const target = local ?? (!reference ? libraryReference(node) : undefined)
        if (target) {
          const use = key ? 'element_access' : ts.isPartOfTypeNode(node) ? 'type' : 'value'
          refer(owner(node) ?? declLocal.get(keyOf(sf))!, target, node.getStart(sf), node.end, use,
            local ? (written(node.parent) ? 'write' : 'read') : undefined)
        }
      }
      const resource = ts.isNewExpression(node) ? resourceLocal.get(keyOf(node)) : undefined
      if (resource) relationships.push(...resourceFacts(node as TS.NewExpression, resource, p, sf))
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const from = owner(node) ?? declLocal.get(keyOf(sf))
        const fact = from ? jsxFact(node) : undefined
        if (fact) relationships.push({ origin: 'framework_adapter', source: { symbol: from }, site: { path: p, range: range(sf, node.getStart(sf), node.getEnd()) }, ...fact })
        // The lazy constant is itself rendered here (#1151); the edge to the loaded component stays.
        const lazyConst = fact && (fact.detail as { rule?: string }).rule === 'lazy' ? aliased(checker.getSymbolAtLocation(node.tagName)) : undefined
        const lazyDecl = lazyConst?.declarations?.[0]
        if (lazyConst && lazyDecl) relationships.push({ type: 'renders', origin: 'framework_adapter', source: { symbol: from }, site: { path: p, range: range(sf, node.getStart(sf), node.getEnd()) }, ...targetOf(lazyConst, lazyDecl), detail: { rule: 'jsx' } })
      }
      ts.forEachChild(node, visit)
    }
    const federation = federationFacts(sf, p)
    relationships.push(...federation.rows)
    for (const why of federation.unread) diagnostics.push({ level: 'warning', message: `${why}: only a literal is read`, path: p })
    const configuration = federation.considered ? (federation.unread.length ? 'partial' : 'complete') : undefined
    visit(sf)
    if (sfc) relationships.push(...templateFacts(sf, sfc, p, (target, start, end) => refer(declLocal.get(keyOf(sf))!, target, start, end, 'value')))
    for (const r of references.values()) relationships.push({ type: 'references', origin: 'semantic_resolver', source: { symbol: r.from }, site: { path: p, range: range(sf, ...r.site) }, ...(r.more.length ? { sites: r.more.map((at) => range(sf, ...at)) } : {}), resolution: 'external' in r.target ? 'resolved_external' : 'resolved', target: r.target, detail: { use: [...r.uses].sort().join(','), ...(r.access ? { access: r.access } : {}) } })
    // The file's routeFacts follow these when the host asks (analyze); they name symbols only, so carryOnce leaves them as they are.
    carryOnce(relationships)
    symbols.push(...clientEndpoints)
    file_results.push({
      path: p, status: 'ok', ...(configuration === 'partial' ? { detail: `configuration_partial:${[...new Set(federation.unread)].join('; ')}` } : {}), local_bindings: lexical.result(),
      navigation_declarations: navigationByFile.get(p), navigation_uses: uses,
      capabilities: { text: 'complete', syntax: 'complete', symbols: 'complete', imports: unresolvedImports ? 'partial' : 'complete', references: 'partial', resolved_calls: unresolvedCalls ? 'partial' : 'complete', framework: sfc || clientEndpoints.length || graphqlUnread || federation.unread.length ? 'partial' : 'unsupported', ...(configuration ? { configuration } : {}) },
    })
  }
  return text(true)
}

/** Where replies go: stdout, or the connection a warm process is serving (#625). */
let out: { write(s: string): unknown } = process.stdout
const send = (msg: unknown) => out.write(JSON.stringify(msg) + '\n')
function handle(line: string, done: () => void): void {
  let req: { id: number; method: string; params: any }
  try { req = JSON.parse(line) } catch { return }
  try {
    if (req.method === 'initialize') {
      if (serving) reset()
      workspace = req.params.workspace
      capturedOnly = req.params.config?.captured_only === true
      clientRules = Array.isArray(req.params.config?.clients) ? req.params.config.clients : []
      repoRoot = capturedOnly ? '' : req.params.repository_root ?? ''
      files = req.params.files
      storeDir = typeof req.params.store_directory === 'string' ? req.params.store_directory : ''
      const s = req.params.config?.declaration_share
      share = typeof s?.directory === 'string' && Number.isInteger(s.part) && Number.isInteger(s.parts) && s.part >= 0 && s.part < s.parts ? s : undefined
      // Built now, not at the first analyze, so the manifest lists exactly the packages the analysis reads.
      buildProjects()
      send({ jsonrpc: '2.0', id: req.id, result: {
        adapter: { id: 'typescript', version: VERSION, protocol_version: '1.7', languages: ['typescript', 'javascript'], toolchain: { typescript: ts.version } },
        capabilities: { syntax: true, symbols: true, imports: true, resolved_calls: true, references: true, framework: false },
        external_inputs: externalInputs,
        // One unit per file, keyed by the outlines it can read: an edit inside a body reanalyses that file alone, an outline change the files importing it (#31).
        units: [...projectOf.keys()].sort().map((p) => ({ id: `${unitKeys.has(p) ? `${p} closure:${unitKeys.get(p)}` : `${p} outline:${outlineDigest}`}${nextKeys.has(p) ? ` next:${nextKeys.get(p)}` : ''}${declaredNear(p).size ? ` deps:${createHash('sha256').update([...declaredNear(p)].sort().join('\n')).digest('hex').slice(0, 16)}` : ''}`, files: [p] })),
      } })
    } else if (req.method === 'workspace') {
      // Every fact this adapter produces belongs to one analysed file.
      send({ jsonrpc: '2.0', id: req.id, result: { symbols: [], relationships: [], file_results: [], diagnostics: [] } })
    } else if (req.method === 'analyze') {
      // The reply is one line written a megabyte at a time, from the result's JSON text (analyze), after the whole result is made.
      const started = performance.now()
      const pieces = analyze(req.params.paths)
      send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `phase analyze ${Math.round(performance.now() - started)} ms` } })
      let chunk = `{"jsonrpc":"2.0","id":${JSON.stringify(req.id)},"result":`
      for (const p of pieces) { chunk += p; if (chunk.length >= 1 << 20) { out.write(chunk); chunk = '' } }
      out.write(`${chunk}}\n`)
    } else if (req.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: req.id, result: {} })
      done()
    } else if (req.method === 'exit') {
      // A warm process another build of the adapter replaces (#625).
      process.exit(0)
    } else {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `unknown method ${req.method}` } })
    }
  } catch (e) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } })
  }
}

/**
 * Everything an index builds, cleared before the next one in a warm process (#625). Only parsed and bound files are kept (sourceFiles,
 * and what is worked out from a file's text alone: parseKeys, textDigests); every other input is read again as a cold process reads it.
 */
function reset(): void {
  for (const c of [projectOf, declLocal, navigationByFile, navigationKeys, overloadOrdinals, overloadedSymbols, declarationKeys, constructorOf, resourceLocal, declaredTables, prismaTables, routeFacts, symbolsByFile, globalSites,
    unitKeys, named, refNames, localFunctions, byteMaps, sfcs, components, relOf, resolutionCaches, resolverOf, blankedFiles, parseWhole, siteBlanks, outlinesKept, programDigests, libraries, declaredEndpoints, nextKeys, nextRoots, declaredAt]) c.clear()
  for (const c of [analysed, viewsOf, routesRead.receivers]) c.clear()
  projects.length = routeSites.length = resolverRoots.length = routesRead.routes.length = routesRead.mounts.length = 0
  declaredLater = undefined
  routesLater = claimsLater = false
  program = current = undefined
  externalInputs = []
  outlineDigest = ''
  outlineStore = outlineVocab = tape = share = undefined
  reparsing = false
  blankRequests = 0
  // Files no program of the last index read are dropped, so the process holds one working tree's files, not every tree it has seen.
  if (readNow.size) for (const key of sourceFiles.keys()) if (!readNow.has(key)) sourceFiles.delete(key)
  readNow.clear()
}

/**
 * A warm process (#625): the host starts this adapter with `--serve <socket>` and connects to it for each index of one repository, one at
 * a time, instead of starting it. Between indexes it keeps the parsed and bound files, so an index parses and binds only those whose text
 * changed. It leaves when idle for PROOFMESH_WARM_IDLE_MS, or after an index that left it over PROOFMESH_WARM_MAX_MB resident (the host sets it to the adapter's memory budget, #1192).
 */
const serveAt = process.argv[2] === '--serve' ? process.argv[3] : undefined
if (!serveAt) readline.createInterface({ input: process.stdin }).on('line', (line) => handle(line, () => process.exit(0)))
else {
  const idleMs = Number(process.env.PROOFMESH_WARM_IDLE_MS) || 15 * 60_000, maxMb = Number(process.env.PROOFMESH_WARM_MAX_MB) || 4096
  let busy = false, idle: NodeJS.Timeout | undefined, settle: NodeJS.Timeout | undefined
  const leave = () => process.exit(0)
  const arm = () => { clearTimeout(idle); idle = setTimeout(leave, idleMs) }
  const server = net.createServer((socket) => {
    // One index of a repository runs at a time; a second connection is refused, and the host starts the adapter cold for it.
    if (busy) { socket.destroy(); return }
    busy = true
    clearTimeout(idle)
    out = socket
    socket.on('error', () => {})
    readline.createInterface({ input: socket }).on('line', (line) => handle(line, () => socket.end()))
    socket.on('close', () => {
      out = process.stdout
      reset()
      busy = false
      arm()
      // Measured once the index that just ended has sealed (a collection beside it would slow it), and only if no other index came.
      clearTimeout(settle)
      settle = setTimeout(() => {
        if (busy) return
        ;(globalThis as { gc?: () => void }).gc?.()
        const rss = process.memoryUsage().rss
        // Why it leaves, for the next index to say at info level (#1192).
        if (rss > maxMb * 1048576) { try { fs.writeFileSync(`${serveAt}.left`, JSON.stringify({ resident_mb: Math.round(rss / 1048576), cap_mb: maxMb })) } catch { /* gone */ } leave() }
      }, 5000)
    })
  })
  server.on('error', () => process.exit(1))
  server.listen(serveAt, () => {
    fs.chmodSync(serveAt, 0o600)
    process.on('exit', () => { for (const f of [serveAt, `${serveAt}.pid`]) try { fs.rmSync(f, { force: true }) } catch { /* gone */ } })
    arm()
  })
}
