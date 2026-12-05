// The Python adapter: declarations and imports from Tree-sitter, and every call's target from Pyright's language server, which
// never runs Python. Pyright is started with no interpreter on its path, so it reads the workspace, its bundled standard library
// stubs, and the repository's installed packages when a virtual environment holds them, and imports nothing.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import readline from 'node:readline'
import { createRequire } from 'node:module'
import { Parser, type Node } from 'web-tree-sitter'
import { alembicFacts } from './alembic.js'
import { ranger, schemaFacts } from './schema.js'
import { byteOffsets, lastLine, parser, send, toolchain, type Range } from './common.js'

const VERSION = '0.3.12'
type Sym = { local_id: string; path: string; kind: string; name: string; qualified_name: string; range: Range; signature: string | null; roles?: string[] }
type Location = { uri?: string; targetUri?: string; range?: { start: { line: number; character: number } }; targetSelectionRange?: { start: { line: number; character: number } } }

let workspace = ''
let pythonFiles = new Set<string>()
let sitePackages: string | null = null
let shadow: string | null = null
let extraPaths: string[] = []
/** Workspace folders an absolute import is also searched in: `src` when the repository uses that layout. */
let sourceRoots: string[] = []
let installed = new Set<string>()
const pyrightRoot = path.dirname(createRequire(import.meta.url).resolve('pyright/package.json'))
const pyrightVersion = JSON.parse(fs.readFileSync(path.join(pyrightRoot, 'package.json'), 'utf8')).version as string
const typeshed = path.join(pyrightRoot, 'dist', 'typeshed-fallback')

// ---- Pyright over the Language Server Protocol ----
// Untyped code can make Pyright infer return types across the whole program for one definition request; PROOFMESH_PYRIGHT_UNANNOTATED=off,
// which the core passes as `pyright_unannotated` at initialize, tells it not to analyse unannotated function bodies, trading some resolution
// inside them for bounded time.
let unannotated: 'on' | 'off' = 'on'
const settings = () => ({ typeCheckingMode: 'off', diagnosticMode: 'openFilesOnly', autoSearchPaths: false, extraPaths, analyzeUnannotatedFunctions: unannotated !== 'off' })
// `pyright: off` in the configuration (PROOFMESH_PYRIGHT=off for the core): Pyright never starts. Declarations and imports still come
// from Tree-sitter, bases and overrides from the imports alone; every call stays unresolved, and the adapter says it resolves none.
let PYRIGHT_OFF = false
/** How long one Pyright request may take before its call is reported unresolved; a stuck request must not stall the whole index. */
// PROOFMESH_PYRIGHT_TEST_REQUEST_MS shortens it for a test.
const REQUEST_MS = Number(process.env.PROOFMESH_PYRIGHT_TEST_REQUEST_MS) || 60000
/** Consecutive requests that time out before a server counts as silent (#769): a file's wait on a live but silent server is then two timeouts, not one per call. */
const STALL_AFTER = 2
// One Pyright language server and what it holds: its pipe, its open files, how many files it has answered. Files are spread over several of these
// (serverCount); each file is analysed start to finish on one, which `ambient` names for every request made inside it.
class Session {
  child!: ChildProcess
  buffer = Buffer.alloc(0)
  nextId = 1
  pending = new Map<number, (v: unknown) => void>()
  openFiles = new Map<string, number>()
  /** Files analysed since the server started; a long session answers ever more slowly on untyped code, so it is replaced after SESSION_FILES. */
  files = 0
  /** Requests that got no answer (timed out, or lost when the server died or was replaced), and why the last one did not: counted per server, so one server's silence never marks another's call unresolved. */
  lost = 0
  lostWhy = 'pyright_timeout'
  /** True from the moment the server's process exits or its pipe closes until it is replaced (#764); nothing is written to a dead server and every request is lost at once. */
  dead = false
  /** How many times this server has died in the run; the first is restarted from, the second gives up (analyse). */
  deaths = 0
  gaveUp = false
  /** Requests in a row that timed out with no answer from the server at all since they were sent; any answer resets it. */
  silent = 0
  /** Answers received from this server so far: a request that times out after another was answered is slow work, not silence (#787). */
  answers = 0
  /** What the server's loss is called: pyright_died, or pyright_stalled when it was alive but silent (#769). */
  deadWhy = 'pyright_died'
  write(m: unknown) { if (PYRIGHT_OFF || this.dead) return; const s = JSON.stringify(m); this.child.stdin!.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`) }
  /** Every request the server holds is lost now, not after REQUEST_MS (each resolver clears its own timer). */
  loseAll(why: string) {
    for (const resolve of [...this.pending.values()]) { this.lost++; this.lostWhy = why; resolve(null) }
    this.pending.clear()
  }
  /** The server is gone: its requests are lost as a death, not a timeout. */
  die(child: ChildProcess, why = 'pyright_died') {
    if (child !== this.child || this.dead) return
    this.dead = true; this.deaths++; this.deadWhy = why
    this.loseAll(why)
  }
  request<T>(method: string, params: unknown): Promise<T | null> {
    return new Promise((resolve) => {
      if (this.dead) { this.lost++; this.lostWhy = this.deadWhy; return resolve(null) }
      const id = this.nextId++, answered = this.answers
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        this.lost++; this.lostWhy = 'pyright_timeout'; resolve(null)
        // A live server that answered nothing twice in a row is treated as dead (killed: SIGTERM waits for a stopped process): its other requests are lost now, and the session restarts or gives up as for a death.
        // Later than this call's own continuation, so the call that timed out is still reported as a timeout.
        // A server that answered anything since this request was sent is working through its queue, so the timeout is not silence (#787).
        if (this.answers === answered && ++this.silent >= STALL_AFTER) { const child = this.child; setImmediate(() => { this.die(child, 'pyright_stalled'); child.kill('SIGKILL') }) }
      }, REQUEST_MS)
      this.pending.set(id, (v) => { clearTimeout(timer); resolve(v as T) })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }
  notify(method: string, params: unknown) { this.write({ jsonrpc: '2.0', method, params }) }
  /** Starts Pyright and completes the LSP handshake; called at initialize and again at every restart. */
  async start() {
    if (PYRIGHT_OFF) return
    // An empty path: Pyright is started by its full path and finds no interpreter to run, so no start-up file of any environment executes (D14).
    // PROOFMESH_PYRIGHT_TEST_SERVER names a script to run in Pyright's place; only tests set it (the core's allowlisted environment never carries it), and the script then gets the adapter's environment.
    const test = process.env.PROOFMESH_PYRIGHT_TEST_SERVER, child = this.child = spawn(process.execPath, [test ?? path.join(pyrightRoot, 'langserver.index.js'), '--stdio'], { env: test ? { ...process.env } : { PATH: '', HOME: process.env.HOME ?? '' }, stdio: ['pipe', 'pipe', 'ignore'] })
    this.dead = false; this.silent = 0; this.deadWhy = 'pyright_died'
    const gone = () => this.die(child)
    child.on('exit', gone); child.on('error', gone); child.stdout!.on('close', gone); child.stdin!.on('error', gone)
    this.child.stdout!.on('data', (d: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, d])
      for (;;) {
        const h = this.buffer.indexOf('\r\n\r\n'); if (h < 0) return
        const len = Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0, h).toString())![1])
        if (this.buffer.length < h + 4 + len) return
        const msg = JSON.parse(this.buffer.subarray(h + 4, h + 4 + len).toString()); this.buffer = this.buffer.subarray(h + 4 + len)
        if (msg.id !== undefined && !msg.method && this.pending.has(msg.id)) { this.silent = 0; this.answers++; this.pending.get(msg.id)!(msg.result ?? null); this.pending.delete(msg.id) }
        else if (msg.method === 'workspace/configuration') this.write({ jsonrpc: '2.0', id: msg.id, result: msg.params.items.map((i: { section?: string }) => (i.section === 'python.analysis' ? settings() : i.section === 'python' ? { analysis: settings() } : {})) })
        else if (msg.id !== undefined && msg.method) this.write({ jsonrpc: '2.0', id: msg.id, result: null })
      }
    })
    const root = `file://${workspace}`
    await this.request('initialize', { processId: process.pid, rootUri: root, workspaceFolders: [{ uri: root, name: 'workspace' }], capabilities: { workspace: { configuration: true }, textDocument: { definition: {} } } })
    this.notify('initialized', {})
    this.notify('workspace/didChangeConfiguration', { settings: { python: { analysis: settings() } } })
  }
  async restart() {
    this.child.kill(); this.buffer = Buffer.alloc(0); this.loseAll('pyright_restarted'); this.openFiles.clear(); this.files = 0
    await this.start()
  }
}
const sessions: Session[] = []
const ambient = new AsyncLocalStorage<Session>()
/** The server the current file is analysed on; the workspace rules, which run outside any file, use the first. */
const here = () => ambient.getStore() ?? sessions[0]!
const request = <T>(method: string, params: unknown) => here().request<T>(method, params)
const notify = (method: string, params: unknown) => here().notify(method, params)

// ---- Declarations ----
type FileFacts = { text: string; at: Uint32Array; tree: { rootNode: Node }; symbols: Sym[]; byName: Map<string, string>; classes: Map<string, Node>; constants: Map<string, string>; ids: Map<number, string> }
const facts = new Map<string, Promise<FileFacts>>()
const moduleOf = (file: string) => file.replace(/\.pyi?$/, '')

function rangeOf(f: { at: Uint32Array }, n: Node): Range {
  return { start_byte: f.at[n.startIndex]!, end_byte: Math.max(f.at[n.endIndex]!, f.at[n.startIndex]! + 1), start_line: n.startPosition.row + 1, end_line: n.endPosition.row + 1 }
}

/** A definition's header as written, up to the colon that opens its body, on one line. */
function header(n: Node): string {
  const body = n.childForFieldName('body')
  return n.text.slice(0, body ? body.startIndex - n.startIndex : undefined).replace(/\s+/g, ' ').trim().replace(/:$/, '').trim()
}

/**
 * Test roles (FR192, FR193). pytest collects the test_ functions of a test_*.py or *_test.py file and the test_ methods of its Test classes;
 * unittest collects the test methods of a TestCase subclass wherever it is. A collected function or method is a test; a class holding one, and the
 * other members of such a class, are test support; a helper function at the top of a test file is neither, and is test code by its file.
 * pytest's python_functions default is the prefix `test`, so `testAdd` and `tester` are collected too.
 */
function testRoles(file: string, declared: Array<{ id: string; node: Node; top: boolean; owner?: string }>, symbols: Sym[]): void {
  const pytestFile = /(^|\/)test_[^/]*\.py$|_test\.py$/.test(file)
  const bySymbol = new Map(symbols.map((s) => [s.local_id, s]))
  const unittestClass = (n: Node) => (n.childForFieldName('superclasses')?.namedChildren ?? []).some((b) => /(^|\.)\w*TestCase$/.test(b.text))
  const pytestClass = (n: Node) => pytestFile && /^Test/.test(n.childForFieldName('name')!.text)
  const testClass = new Map(declared.filter((d) => d.node.type === 'class_definition').map((d) => [d.id, unittestClass(d.node) ? 'unittest' : pytestClass(d.node) ? 'pytest' : null]))
  const entries = new Set<string>()
  for (const d of declared) {
    if (d.node.type !== 'function_definition') continue
    const name = d.node.childForFieldName('name')!.text
    const kind = d.owner ? testClass.get(d.owner) : null
    if ((d.top && pytestFile && /^test/.test(name)) || (kind === 'unittest' && /^test/.test(name)) || (kind === 'pytest' && /^test/.test(name))) entries.add(d.id)
  }
  const holding = new Set(declared.filter((d) => d.node.type === 'class_definition' && (testClass.get(d.id) === 'unittest' || [...entries].some((e) => declared.find((x) => x.id === e)!.owner === d.id))).map((d) => d.id))
  for (const d of declared) {
    const s = bySymbol.get(d.id)!
    if (entries.has(d.id)) s.roles = ['test']
    else if (holding.has(d.id) || (d.owner && holding.has(d.owner))) s.roles = ['test_support']
  }
}

function readFacts(file: string): Promise<FileFacts> {
  let f = facts.get(file)
  if (!f) {
    f = (async () => {
      const text = fs.readFileSync(path.join(workspace, file), 'utf8')
      const at = byteOffsets(text)
      const tree = (await parser('python')).parse(text)!
      const module = moduleOf(file)
      // An empty file, such as a bare __init__.py, has no byte to cite, so it has no symbol.
      const symbols: Sym[] = text ? [{ local_id: `${file}#module`, path: file, kind: 'module', name: path.posix.basename(module), qualified_name: module, range: { start_byte: 0, end_byte: at[text.length]!, start_line: 1, end_line: lastLine(text) }, signature: null }] : []
      // Where each declaration's name sits, so a definition Pyright reports maps back to the symbol it names.
      const byName = new Map<string, string>()
      const classes = new Map<string, Node>()
      const declared: Array<{ id: string; node: Node; top: boolean; owner?: string }> = []
      // A declaration's local id names no byte position, so an edit that moves it leaves the facts of the files that name it valid; a redefinition takes an ordinal.
      const ids = new Map<number, string>(), taken = new Map<string, number>()
      const overload = /^(?:[\w.]+\.)?overload$/
      const walk = (n: Node, chain: string[], inClass: boolean, ownerId?: string) => {
        // A run of `@overload` stubs and the definition that follows them is one symbol, the first stub's, over the whole run: the stubs are
        // typing declarations, and the checkers' own index (scip-python) declares the name once (#634). The run's last definition is its signature.
        let run: Sym | undefined
        for (const c of n.namedChildren) {
          const d = c.type === 'decorated_definition' ? c.childForFieldName('definition') ?? c : c
          if (c.type === 'comment') continue
          if (run && d.type === 'function_definition' && d.childForFieldName('name')!.text === run.name) {
            const r = rangeOf({ at }, d), nameNode = d.childForFieldName('name')!
            run.range = { ...run.range, end_byte: r.end_byte, end_line: r.end_line }; run.signature = header(d)
            ids.set(d.startIndex, run.local_id); byName.set(`${nameNode.startPosition.row}:${nameNode.startPosition.column}`, run.local_id)
            const body = d.childForFieldName('body')
            if (body) walk(body, [...chain, run.name], false, run.local_id)
            if (!decoratedAs({ tree }, c, overload)) run = undefined
            continue
          }
          run = undefined
          if (d.type === 'class_definition' || d.type === 'function_definition') {
            const name = d.childForFieldName('name')!.text
            // A property is its getter; its setter and deleter share the name, so they take their parameters as a suffix (FR146).
            const decorators = c.type === 'decorated_definition' ? c.namedChildren.filter((x) => x.type === 'decorator').map((x) => x.text.replace(/^@\s*/, '')) : []
            const accessor = inClass && d.type === 'function_definition' && decorators.some((t) => /^\w+\.(setter|deleter)\b/.test(t))
            const property = accessor || (inClass && d.type === 'function_definition' && (decorators.some((t) => /^(?:[\w.]+\.)?(?:property|cached_property)$/.test(t)) || decoratedAs({ tree }, c, /^(?:[\w.]+\.)?(?:property|cached_property)$/)))
            const kind = d.type === 'class_definition' ? 'class' : property ? 'property' : inClass ? 'method' : 'function'
            const params = accessor ? `(${(d.childForFieldName('parameters')?.namedChildren ?? []).slice(1).map((p) => (p.childForFieldName('name') ?? p.namedChildren[0] ?? p).text).join(',')})` : ''
            const qualified = `${module}:${[...chain, name].join('.')}${params}`, again = taken.get(qualified) ?? 0, id = `${file}#${qualified}${again ? `~${again}` : ''}`
            taken.set(qualified, again + 1); ids.set(d.startIndex, id)
            const sym: Sym = { local_id: id, path: file, kind, name, qualified_name: qualified, range: rangeOf({ at }, d), signature: header(d) }
            symbols.push(sym)
            if (kind !== 'class' && kind !== 'property' && decoratedAs({ tree }, c, overload)) run = sym
            const nameNode = d.childForFieldName('name')!
            byName.set(`${nameNode.startPosition.row}:${nameNode.startPosition.column}`, id)
            if (d.type === 'class_definition') classes.set(id, d)
            declared.push({ id, node: d, top: chain.length === 0, ...(inClass && ownerId ? { owner: ownerId } : {}) })
            const body = d.childForFieldName('body')
            if (body) walk(body, [...chain, name], d.type === 'class_definition', id)
          } else if (!['lambda'].includes(c.type)) walk(c, chain, false)
        }
      }
      walk(tree.rootNode, [], false)
      testRoles(file, declared, symbols)
      // Module-level string constants, so a path kept in one (`PATH = "/api/x"`) is read where it is used.
      const constants = new Map<string, string>()
      for (const n of tree.rootNode.namedChildren) {
        const a = n.type === 'expression_statement' ? n.namedChildren[0] : undefined
        const l = a?.type === 'assignment' ? a.childForFieldName('left') : null, r = a?.type === 'assignment' ? a.childForFieldName('right') : null
        if (l?.type === 'identifier' && r?.type === 'string') constants.set(l.text, stringValue(r))
      }
      return { text, at, tree, symbols, byName, classes, constants, ids }
    })()
    facts.set(file, f)
  }
  return f
}

// ---- HTTP clients (A7): outbound calls to an endpoint named by a path literal ----
/** A string literal's text, with each f-string interpolation as `{}`. */
function stringValue(n: Node): string {
  return n.namedChildren.map((c) => (c.type === 'string_content' ? c.text : c.type === 'interpolation' ? '{}' : c.type === 'escape_sequence' ? c.text : '')).join('')
}
/** A string literal's text, or null for anything else, an f-string with an interpolation included. */
const stringLiteral = (n: Node | null | undefined) => (n?.type === 'string' && !n.namedChildren.some((c) => c.type === 'interpolation') ? stringValue(n) : null)
const VERBS: Array<[RegExp, string]> = [[/^_?(get|fetch)/i, 'GET'], [/^_?(post|push|create|send|submit)/i, 'POST'], [/^_?put/i, 'PUT'], [/^_?patch/i, 'PATCH'], [/^_?(delete|remove)/i, 'DELETE'], [/^_?(request|call)/i, 'ANY']]
/**
 * An HTTP call: a callee whose name says the verb (`get`, `post`, `_push`, `request`...), with a first argument that is a path
 * literal, an f-string with a literal start, or a module constant, beginning with `/` or `http` or shaped like a route relative
 * to a base URL (`rates/add`); `request("POST", path)` takes the verb from its first argument. The endpoint is `VERB path`
 * without scheme, host, query or leading slash, each interpolation a `{param}`; the link rules match it against what another
 * repository exposes. A path built any other way is not reported. A constructor (`httpx.Request("POST", url)`, capitalised) sends
 * nothing; a callee that only begins with a verb word (`get_provider`, `_patch_mime`) is a call only on an HTTP client receiver or
 * in a file that imports an HTTP library; a media type (`image/png`) is no route; a leading base-URL interpolation is not a segment.
 */
const HTTP_RECEIVER = /client|session|http|requests|api/i
const HTTP_IMPORT = /^\s*(import|from)\s+(httpx|requests|aiohttp|urllib3?|http\.client|httplib2|treq|pycurl)\b/m
const MEDIA_TYPE = /^(application|audio|font|image|message|model|multipart|text|video)\//i
const ROUTE_REGISTRATION = new Set(['add_api_route', 'add_route', 'route', 'add_url_rule', 'api_route', 'websocket'])
function httpEndpoint(f: FileFacts, call: Node): { endpoint: string; absolute: boolean; host: Record<string, string> } | undefined {
  // A decorated route (`@router.get("/x")`) or a route registration declares what this service exposes; it calls nothing.
  if (call.parent?.type === 'decorator') return undefined
  const fn = call.childForFieldName('function')!
  const last = fn.type === 'attribute' ? fn.childForFieldName('attribute')!.text : fn.text
  if (ROUTE_REGISTRATION.has(last)) return undefined
  const name = fn.type === 'identifier' ? fn.text : fn.type === 'attribute' ? fn.childForFieldName('attribute')!.text : ''
  let verb = VERBS.find(([re]) => re.test(name))?.[1]
  if (!verb || /^[A-Z]/.test(name)) return undefined
  if (!/^_?(get|fetch|post|push|create|send|submit|put|patch|delete|remove|request|call)$/i.test(name) && !(fn.type === 'attribute' && HTTP_RECEIVER.test(fn.childForFieldName('object')!.text)) && !HTTP_IMPORT.test(f.text)) return undefined
  const args = call.childForFieldName('arguments')?.namedChildren.filter((c) => c.type !== 'comment' && c.type !== 'keyword_argument') ?? []
  // `request("POST", path)`: the verb is the first argument and the path the second.
  const method = args[0]?.type === 'string' ? stringValue(args[0]).toUpperCase() : ''
  const first = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method) ? ((verb = method), args[1]) : args[0]
  if (!first) return undefined
  let raw = first.type === 'string' ? stringValue(first) : first.type === 'identifier' ? f.constants.get(first.text) : undefined
  // A leading interpolation of a module constant (`f"{BASE_PATH}/reports"`) is the constant's text, not an unknown base URL: the path keeps its prefix (#795).
  const lead = first.type === 'string' && raw?.startsWith('{}') ? first.namedChildren.find((c) => c.type !== 'string_start' && c.type !== 'string_end') : undefined
  const known = lead?.type === 'interpolation' && lead.namedChildren[0]?.type === 'identifier' ? f.constants.get(lead.namedChildren[0].text) : undefined
  if (known !== undefined && raw) raw = known + raw.slice(2)
  // A path starts with `/` or a scheme, or is relative to a base URL and shaped like a route (`rates/add`).
  if (!raw || !(/^(\/|https?:\/\/)/.test(raw) || (/^[\w.{}-]+(\/[\w.{}-]+)+(\?|$)/.test(raw) && !MEDIA_TYPE.test(raw)))) return undefined
  let path = raw.replace(/^https?:\/\/[^/]*/, '').split('?')[0]!.replace(/\{\}/g, '{param}').replace(/^\/+|\/+$/g, '')
  // A base-URL variable (`f"{self._base}/orders/add"`) is the host, not a first segment.
  if (!/^(\/|https?:)/.test(raw)) path = path.replace(/^(\{param\}\/)+/, '')
  // A bare host, or a path of interpolations alone, names no operation.
  // A URL that names its host states its whole path: no base adds a prefix to it (#865).
  // The host names the service called (#902): a literal URL keeps its scheme, host and port (never the credentials) and its path with the leading slash; a URL whose host is built at run time, or a path on an unknown base, says so and guesses nothing.
  const url = /^(https?):\/\/([^/?#]*)([^?#]*)/.exec(raw), authority = url?.[2]?.replace(/^.*@/, '')
  const host: Record<string, string> = url ? (authority!.includes('{}') ? { host_unresolved: 'true' } : { url_scheme: url[1]!, url_host: authority!, url_path: (url[3] || '/').replace(/\{\}/g, '{param}') }) : raw.startsWith('{}') ? { host_unresolved: 'true' } : {}
  return /[\w.-]/.test(path.replace(/\{param\}/g, '')) ? { endpoint: `${verb} ${path}`, absolute: /^https?:/.test(raw), host } : undefined
}

// ---- Imports ----
/** The workspace file a module path names: the module itself, or its package's __init__. */
function moduleFile(dotted: string, base = ''): string | null {
  const rel = path.posix.join(base, ...dotted.split('.').filter(Boolean))
  for (const c of [`${rel}.py`, `${rel}.pyi`, `${rel}/__init__.py`, `${rel}/__init__.pyi`]) if (pythonFiles.has(c.replace(/^\.\//, ''))) return c.replace(/^\.\//, '')
  return null
}

type ImportRef = { node: Node; base: string; dotted: string; names: string[]; relative: boolean }
function importRefs(file: string, f: FileFacts): ImportRef[] {
  const dir = path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file)
  const nameOf = (c: Node) => (c.type === 'aliased_import' ? c.childForFieldName('name')! : c).text
  const out: ImportRef[] = []
  for (const n of f.tree.rootNode.descendantsOfType(['import_statement', 'import_from_statement'])) {
    const listed = n.namedChildren.filter((c) => c.type === 'dotted_name' || c.type === 'aliased_import')
    if (n.type === 'import_statement') {
      for (const c of listed) out.push({ node: n, base: '', dotted: nameOf(c), names: [], relative: false })
      continue
    }
    const moduleName = n.childForFieldName('module_name')!
    const names = listed.filter((c) => c.startIndex !== moduleName.startIndex).map(nameOf)
    if (moduleName.type !== 'relative_import') { out.push({ node: n, base: '', dotted: moduleName.text, names, relative: false }); continue }
    const dots = moduleName.text.match(/^\.+/)![0].length, parts = dir.split('/').filter(Boolean)
    out.push({ node: n, base: parts.slice(0, Math.max(0, parts.length - (dots - 1))).join('/'), dotted: moduleName.text.slice(dots), names, relative: true })
  }
  return out
}

/** The file that declares `name` at module level, found through the from-imports (and star imports) that re-export it from `file`. */
async function declaringFile(file: string, name: string, depth = 4): Promise<string | undefined> {
  const f = await readFacts(file)
  if (f.symbols.some((s) => s.qualified_name === `${moduleOf(file)}:${name}`)) return file
  if (!depth) return undefined
  for (const r of importRefs(file, f)) {
    if (r.node.type !== 'import_from_statement') continue
    const bound = r.node.childrenForFieldName('name').find((c) => (c.type === 'aliased_import' ? c.childForFieldName('alias')! : c).text === name)
    const original = bound ? (bound.type === 'aliased_import' ? bound.childForFieldName('name')! : bound).text : r.node.namedChildren.some((c) => c.type === 'wildcard_import') ? name : undefined
    if (!original) continue
    for (const m of targets({ ...r, names: [] })) { const found = await declaringFile(m, original, depth - 1); if (found) return found }
  }
  return undefined
}

/** The repository files an import names. `from . import x` imports submodule x when there is one; otherwise a name from the package. */
function targets(r: ImportRef): string[] {
  // An absolute import is searched from the workspace root, then from the source folder (the src layout), as Pyright is told to.
  for (const base of r.relative ? [r.base] : ['', ...sourceRoots]) {
    const subs = r.names.map((n) => moduleFile([r.dotted, n].filter(Boolean).join('.'), base)).filter((x): x is string => !!x)
    const found = subs.length ? subs : [moduleFile(r.dotted, base)].filter((x): x is string => !!x)
    if (found.length) return found
  }
  return []
}

/** Every workspace file Pyright may read to resolve this file's imports: each package on a dotted path and the module itself, as
 *  source or stub, searched as Pyright searches: from the workspace root and, for an absolute import, from the importing file's own
 *  directory and each editable install's directory too. */
function dependencies(file: string, f: FileFacts, dirs: Set<string>): { files: string[]; dirs: string[] } {
  const dir = path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file)
  const out = new Set<string>(), seen = new Set<string>()
  const editable = extraPaths.filter((p) => p.startsWith(workspace + '/')).map((p) => path.relative(workspace, p))
  for (const r of importRefs(file, f)) {
    const parts = r.dotted.split('.').filter(Boolean)
    const named = [...parts.map((_, k) => parts.slice(0, k + 1)), ...r.names.map((n) => [...parts, n]), ...(r.relative ? [[]] : [])]
    for (const base of r.relative ? [r.base] : ['', dir, ...editable]) {
      for (const p of named) {
        const rel = path.posix.join(base, ...p)
        // A directory with no __init__ is a namespace package: it makes an import resolve, or not, though no file is named.
        if (dirs.has(rel)) seen.add(rel)
        for (const c of [`${rel}.py`, `${rel}.pyi`, `${rel}/__init__.py`, `${rel}/__init__.pyi`]) if (pythonFiles.has(c.replace(/^\.\//, ''))) out.add(c.replace(/^\.\//, ''))
      }
    }
  }
  out.delete(file)
  return { files: [...out].sort(), dirs: [...seen].sort() }
}

const DEFINITION = new Set(['function_definition', 'class_definition', 'decorated_definition'])
/** Decorators that never make Pyright read the body they wrap. */
const SAFE_DECORATOR = /^(?:[\w.]+\.)?(?:property|cached_property|staticmethod|classmethod|abstractmethod|overload|override|wraps\(.*\)|\w+\.(?:setter|getter|deleter))$/s
/** A comment Pyright reads: a type comment, or a `# pyright:` line that sets how strictly it infers. */
const READ_COMMENT = /^#\s*(?:type|pyright)\s*:/
/**
 * Whether Pyright can read nothing of a function's body for an importer: it has a written return type, only safe decorators, no
 * `global`, `nonlocal` or `setattr`, and, as a method that is not static, assigns no attribute through its first parameter or a name
 * bound to it (whatever the parameter is called), since Pyright infers a member's type from such assignments. In doubt it says no.
 */
function bodyHidden(n: Node, body: Node): boolean {
  if (!n.childForFieldName('return_type') || /\b(?:global|nonlocal|setattr)\b/.test(body.text)) return false
  const wrapper = n.parent?.type === 'decorated_definition' ? n.parent : undefined
  const decorators = (wrapper?.namedChildren ?? []).filter((d) => d.type === 'decorator').map((d) => d.text.replace(/^@\s*/, ''))
  if (!decorators.every((d) => SAFE_DECORATOR.test(d))) return false
  if ((wrapper ?? n).parent?.parent?.type !== 'class_definition' || decorators.some((d) => /^(?:[\w.]+\.)?staticmethod$/.test(d))) return true
  const first = n.childForFieldName('parameters')?.namedChildren[0]
  const self = first?.type === 'identifier' ? first : first && ['typed_parameter', 'default_parameter', 'typed_default_parameter'].includes(first.type) ? (first.childForFieldName('name') ?? first.namedChildren[0]) : undefined
  if (self?.type !== 'identifier') return false
  const names = new Set([self.text])
  const assignments = body.descendantsOfType(['assignment', 'augmented_assignment', 'for_statement', 'for_in_clause', 'as_pattern', 'named_expression'])
  // A name bound to the parameter (`me = self`, `(me := self)`) is the parameter too, however many hops.
  for (let grew = true; grew;) {
    grew = false
    for (const a of assignments) {
      const walrus = a.type === 'named_expression'
      const [l, r] = [a.childForFieldName(walrus ? 'name' : 'left'), a.childForFieldName(walrus ? 'value' : 'right')]
      if ((walrus || a.type === 'assignment') && l?.type === 'identifier' && r?.type === 'identifier' && names.has(r.text) && !names.has(l.text)) { names.add(l.text); grew = true }
    }
  }
  return !assignments.some((a) => {
    const target = a.type === 'as_pattern' ? a.childForFieldName('alias') : a.childForFieldName('left')
    return !!target && [target, ...target.descendantsOfType('attribute')].some((t) => t.type === 'attribute' && names.has(t.childForFieldName('object')?.text ?? ''))
  })
}
/**
 * A file as an importer can observe it (#867): its syntax tree, each node bracketed with its type and each token with its text, so no
 * other comment, blank line, indentation width or position counts, nor the body of a function Pyright reads nothing of (bodyHidden).
 * shortcut: any other body counts token for token, so an edit in one re-analyses every importer; Pyright infers an unannotated return
 * type, and an attribute's or a global's type, from such bodies.
 * A top-level definition in `unseen` is left out (#1166), and in a Pulumi program the byte offset of each call that may construct a
 * resource is kept, since a resource's id holds it and an importer names that id.
 */
function outline(f: FileFacts, unseen: Set<number>, pulumi: boolean): string {
  const bare = new Set<number>()
  for (const n of f.tree.rootNode.descendantsOfType('function_definition')) {
    const body = n.childForFieldName('body')
    if (body && bodyHidden(n, body)) bare.add(body.startIndex)
  }
  const out: string[] = [], c = f.tree.rootNode.walk()
  for (;;) {
    const type = c.nodeType
    if (pulumi && type === 'call' && resourceCandidate(c.currentNode)) out.push(`@${f.at[c.startIndex]}`)
    if (type === 'comment') { if (READ_COMMENT.test(c.nodeText)) out.push(c.nodeText) }
    else if (unseen.has(c.startIndex) && DEFINITION.has(type)) { /* no importer can name it */ }
    else if (c.currentFieldName === 'body' && bare.has(c.startIndex)) out.push('...')
    else if (c.gotoFirstChild()) { out.push(`(${type}`); continue }
    else out.push(c.nodeText)
    while (!c.gotoNextSibling()) { if (!c.gotoParent()) { c.delete(); return out.join('\0') } out.push(')') }
  }
}

/** Units (A16): one per file, keyed by its own text and a digest of the outlines of every file it imports, directly or not (the import
 *  graph's strongly connected groups, each digested over its dependencies' digests), and by what the repository's other files could
 *  change for it: which files and directories its imports find, whether each module root it names is in the repository, and whether
 *  any file imports Pulumi or the source folder exists. No list of paths is in a key (#856), so adding or removing a module nothing
 *  it imports is named by re-analyses that file alone. An edit that leaves a file's outline alone re-analyses that file only; one that
 *  changes it re-analyses the files that import it, directly or not. */
async function units(): Promise<Array<{ id: string; files: string[]; depends_on: string[] }>> {
  const files = [...pythonFiles].sort()
  const all = await Promise.all(files.map(readFacts))
  const dirs = new Set(files.flatMap((p) => { const out: string[] = []; for (let d = path.posix.dirname(p); d !== '.' && d !== '/'; d = path.posix.dirname(d)) out.push(d); return out }))
  const found = new Map(files.map((p, i) => [p, dependencies(p, all[i]!, dirs)] as const))
  const deps = new Map(files.map((p) => [p, found.get(p)!.files] as const))
  // A top-level function or class whose name no other file spells, and its own file spells once, is unseen (#1166): no importer can
  // name it, through an import, a module attribute, a star import, a string or a comment, so appending one re-analyses its file alone.
  // A dunder (a module `__getattr__`) or a name that is not plain ASCII always counts.
  const tops = all.map((f) => f.tree.rootNode.namedChildren.flatMap((c) => {
    const d = c.type === 'decorated_definition' ? c.childForFieldName('definition') : c, name = d && DEFINITION.has(d.type) ? d.childForFieldName('name')?.text : undefined
    return name && /^[A-Za-z_]\w*$/.test(name) && !/^__.*__$/.test(name) ? [{ start: c.startIndex, name }] : []
  }))
  const named = new Set(tops.flat().map((t) => t.name)), filesSpelling = new Map<string, number>()
  const spelled = all.map((f) => {
    const here = new Map<string, number>()
    for (const [w] of f.text.matchAll(/\w+/g)) if (named.has(w)) here.set(w, (here.get(w) ?? 0) + 1)
    for (const w of here.keys()) filesSpelling.set(w, (filesSpelling.get(w) ?? 0) + 1)
    return here
  })
  const pulumi = await importsPackage(/^pulumi/)
  const outlines = new Map(files.map((p, i) => {
    const unseen = new Set(tops[i]!.filter((t) => spelled[i]!.get(t.name) === 1 && filesSpelling.get(t.name) === 1).map((t) => t.start))
    return [p, createHash('sha256').update(outline(all[i]!, unseen, pulumi)).digest('hex')] as const
  }))
  // A class in any file implements a Protocol in any other whose methods it has, imported or not, so every file reads the Protocols.
  const protocolShapes = (await protocols()).map((p) => [p.id, [...p.methods].map(([n, m]) => [n, m.id, arity(m.name.parent!)])])
  // What a file's calls and Pulumi rules read of the whole repository: the module roots its imports name, the two repository-wide flags, and the Protocols.
  const everywhere = JSON.stringify([sourceRoots, pulumi, protocolShapes])
  const roots = new Map(files.map((p, i) => [p, [...new Set([...imported(all[i]!).values()].map((v) => v.split('.')[0]!))].sort().map((r) => `${r}:${isWorkspaceModule(r)}`)] as const))
  const index = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], onStack = new Set<string>(), groups: string[][] = []
  // Tarjan's algorithm. shortcut: recursive, so an import chain thousands of modules deep could exhaust the stack; make it iterative then.
  const visit = (v: string) => {
    index.set(v, index.size); low.set(v, index.get(v)!); stack.push(v); onStack.add(v)
    for (const w of deps.get(v)!) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)) }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!))
    }
    if (low.get(v) === index.get(v)) {
      const group: string[] = []
      for (let w = stack.pop()!; ; w = stack.pop()!) { onStack.delete(w); group.push(w); if (w === v) break }
      groups.push(group.sort())
    }
  }
  for (const p of files) if (!index.has(p)) visit(p)
  // A group is listed after every group it imports, so each digest finds its dependencies' digests made.
  // A file outside an import cycle is keyed without its own outline, which its text already keys: a name another file starts or stops
  // spelling changes the outline (#1166) and re-analyses its importers, not the file itself.
  const digestOf = new Map<string, string>(), ownOf = new Map<string, string>()
  const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16)
  for (const g of groups) {
    const imported = [...new Set(g.flatMap((p) => deps.get(p)!.filter((d) => !g.includes(d)).map((d) => digestOf.get(d)!)))].sort()
    const digest = hash([g.map((p) => [p, outlines.get(p), found.get(p)!.files, found.get(p)!.dirs, roots.get(p)]), imported, everywhere])
    for (const p of g) { digestOf.set(p, digest); ownOf.set(p, g.length > 1 ? digest : hash([[[p, found.get(p)!.files, found.get(p)!.dirs, roots.get(p)]], imported, everywhere])) }
  }
  return files.map((p) => ({ id: `${p}:${ownOf.get(p)}`, files: [p], depends_on: [] }))
}

// ---- Calls ----
const stubModule = (rel: string) => rel.replace(/\.pyi?$/, '').replace(/\/__init__$/, '').split('/').join('.')
const stubTrees = new Map<string, Promise<{ rootNode: Node }>>()
/** The qualified name of the declaration at a line of a stub or installed module: its enclosing classes, then its own name. */
async function nameAt(file: string, line: number, character: number): Promise<string | null> {
  let t = stubTrees.get(file)
  if (!t) { t = parser('python').then((p) => p.parse(fs.readFileSync(file, 'utf8'))!); stubTrees.set(file, t) }
  let node: Node | null = (await t).rootNode.descendantForPosition({ row: line, column: character })
  const chain: string[] = []
  let own: string | null = null
  for (; node; node = node.parent) {
    if (node.type === 'function_definition' || node.type === 'class_definition') {
      const n = node.childForFieldName('name')!.text
      if (own === null) own = n; else chain.unshift(n)
    }
  }
  return own === null ? null : [...chain, own].join('.')
}

type Found = { file: string; start: { line: number; character: number } }
/** Where Pyright says a name is defined, or null when it answered nothing in time. The file must be open: Pyright answers nothing in a closed one. */
async function definitionsOf(file: string, name: Node): Promise<Found[] | null> {
  if (PYRIGHT_OFF) return []
  const session = here(), before = session.lost
  const raw = await session.request<Location | Location[] | null>('textDocument/definition', { textDocument: { uri: `file://${path.join(workspace, file)}` }, position: { line: name.startPosition.row, character: name.startPosition.column } })
  if (session.lost > before) return null
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).map((l) => ({ file: decodeURIComponent((l.targetUri ?? l.uri ?? '').replace(/^file:\/\//, '')), start: (l.targetSelectionRange ?? l.range)!.start }))
}
const inRepository = (l: Found) => l.file.startsWith(workspace + '/') && pythonFiles.has(path.relative(workspace, l.file))
/** The workspace declaration a definition names, if it names a class or function. */
const declaredAt = async (l: Found) => (inRepository(l) ? (await readFacts(path.relative(workspace, l.file))).byName.get(`${l.start.line}:${l.start.character}`) : undefined)
const fileOf = (id: string) => id.slice(0, id.lastIndexOf('#'))

/** Runs fn with the file open in Pyright; opened and closed once however many callers nest. */
async function inOpenFile<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const { openFiles } = here()
  const uri = `file://${path.join(workspace, file)}`, { text } = await readFacts(file)
  const n = openFiles.get(file) ?? 0
  if (!n) notify('textDocument/didOpen', { textDocument: { uri, languageId: 'python', version: 1, text } })
  openFiles.set(file, n + 1)
  try { return await fn() } finally {
    const left = openFiles.get(file)! - 1
    if (left) openFiles.set(file, left)
    else { openFiles.delete(file); notify('textDocument/didClose', { textDocument: { uri } }) }
  }
}

type Resolution = { resolution: 'resolved'; target: { symbol: string } } | { resolution: 'resolved_external'; target: { external: { module: string; name: string } } } | { resolution: 'unresolved'; reason: string; detail?: Record<string, string> } | { resolution: 'candidate'; target?: undefined; candidates: string[] }

/** Whether the repository has a Python module or package of this top-level name, at its root or under a source folder. */
const workspaceRoots = new Map<string, boolean>()
function isWorkspaceModule(root: string): boolean {
  let r = workspaceRoots.get(root)
  if (r === undefined) { r = [...pythonFiles].some((p) => p.startsWith(`${root}/`) || p === `${root}.py` || p.includes(`/${root}/`) || p.endsWith(`/${root}.py`)); workspaceRoots.set(root, r) }
  return r
}

async function resolveCall(file: string, f: FileFacts, call: Node): Promise<Resolution> {
  const fn = call.childForFieldName('function')!
  const name = fn.type === 'identifier' ? fn : fn.type === 'attribute' ? fn.childForFieldName('attribute') : null
  if (!name) {
    const inner = fn.type === 'call' ? fn.childForFieldName('function') : null
    return { resolution: 'unresolved', reason: inner?.text === 'getattr' ? 'dynamic_element_access' : 'chained_callee' }
  }
  if (PYRIGHT_OFF) return { resolution: 'unresolved', reason: 'outside_capability', detail: { why: 'pyright_off' } }
  const locations = await definitionsOf(file, name)
  if (!locations) return { resolution: 'unresolved', reason: 'outside_capability', detail: { why: here().lostWhy } }
  if (!locations.length) {
    // A call on a module an import binds (`models.DateTimeField`) is a module call whose package is not here, not a receiver of unknown type.
    const viaImport = fn.type === 'attribute' ? dotted(f, fn) : undefined
    if (viaImport && !isWorkspaceModule(viaImport.split('.')[0]!)) return { resolution: 'unresolved', reason: 'outside_capability', detail: { why: 'module_not_installed', module: viaImport.slice(0, viaImport.lastIndexOf('.')) } }
    return { resolution: 'unresolved', reason: fn.type === 'attribute' ? 'untyped_receiver' : 'unknown_name' }
  }
  const inWorkspace = locations.filter(inRepository)
  if (inWorkspace.length) {
    const ids = [...new Set(await Promise.all(inWorkspace.map(declaredAt)))].filter((x): x is string => !!x)
    if (ids.length === 1) return { resolution: 'resolved', target: { symbol: ids[0]! } }
    if (ids.length > 1) return { resolution: 'candidate', candidates: ids }
    // The name leads to a variable, a parameter or an attribute, not a declaration: what it holds is not known statically.
    return { resolution: 'unresolved', reason: 'untyped_receiver' }
  }
  const first = locations[0]!
  const external = async (module: string) => ({ resolution: 'resolved_external' as const, target: { external: { module, name: (await nameAt(first.file, first.start.line, first.start.character)) ?? name.text } } })
  if (first.file.startsWith(path.join(typeshed, 'stdlib') + '/')) return external(stubModule(path.relative(path.join(typeshed, 'stdlib'), first.file)))
  if (first.file.startsWith(path.join(typeshed, 'stubs') + '/')) {
    // A bundled stub only describes a package; unless the package is installed, the code it calls is not here.
    const [dist, ...rest] = path.relative(path.join(typeshed, 'stubs'), first.file).split('/')
    const module = stubModule(rest.join('/'))
    if (!installed.has(module.split('.')[0]!)) return { resolution: 'unresolved', reason: 'dependency_missing', detail: { package: dist! } }
    return external(module)
  }
  const installedAt = [sitePackages, shadow].find((r) => r && first.file.startsWith(r + '/'))
  if (installedAt) return external(stubModule(path.relative(installedAt, first.file)))
  return { resolution: 'unresolved', reason: 'outside_capability' }
}

// ---- Classes: each base a workspace class by Pyright, or else the path its file's imports give it ----
const bindings = new WeakMap<FileFacts, Map<string, string>>()
/** What each name an absolute import binds stands for: `models` is `django.db.models` after `from django.db import models`. */
function imported(f: FileFacts): Map<string, string> {
  let m = bindings.get(f)
  if (m) return m
  m = new Map()
  for (const n of f.tree.rootNode.descendantsOfType(['import_statement', 'import_from_statement'])) {
    const from = n.type === 'import_from_statement' ? n.childForFieldName('module_name')! : null
    if (from?.type === 'relative_import') continue
    for (const c of n.childrenForFieldName('name')) {
      const name = (c.type === 'aliased_import' ? c.childForFieldName('name')! : c).text
      const alias = c.type === 'aliased_import' ? c.childForFieldName('alias')!.text : from ? name : name.split('.')[0]!
      m.set(alias, from ? `${from.text}.${name}` : c.type === 'aliased_import' ? name : alias)
    }
  }
  bindings.set(f, m)
  return m
}

/** The dotted path a name or attribute chain stands for through its file's absolute imports: `models.Model` is `django.db.models.Model`. */
function dotted(f: FileFacts, n: Node): string | undefined {
  const parts: string[] = []
  for (; n.type === 'attribute'; n = n.childForFieldName('object')!) parts.unshift(n.childForFieldName('attribute')!.text)
  const bound = n.type === 'identifier' ? imported(f).get(n.text) : undefined
  return bound === undefined ? undefined : [bound, ...parts].join('.')
}

/** Whether a decorated definition carries a decorator the pattern matches, by its text or by the dotted name its import gives (`from builtins import property as prop`). */
function decoratedAs(f: { tree: { rootNode: Node } }, c: Node, re: RegExp): boolean {
  return c.type === 'decorated_definition' && c.namedChildren.some((x) => {
    if (x.type !== 'decorator') return false
    const e = x.namedChildren[0]!, target = e.type === 'call' ? e.childForFieldName('function')! : e
    return re.test(target.text) || re.test(dotted(f as FileFacts, target) ?? '')
  })
}

/** The workspace class a name refers to, by Pyright; the file must be open. */
async function classAt(file: string, name: Node): Promise<string | undefined> {
  for (const id of await Promise.all(((await definitionsOf(file, name)) ?? []).map(declaredAt))) if (id && (await readFacts(fileOf(id))).classes.has(id)) return id
  return undefined
}

type Base = { node: Node; symbol?: string; external?: string }
const bases = new Map<string, Promise<Base[]>>()
/** A class's bases. A package that is not installed leaves Pyright nothing to resolve, so its classes are named by the imports. */
function basesOf(id: string): Promise<Base[]> {
  let b = bases.get(id)
  if (!b) {
    b = (async () => {
      const file = fileOf(id), f = await readFacts(file)
      const nodes = f.classes.get(id)!.childForFieldName('superclasses')?.namedChildren.filter((c) => c.type === 'identifier' || c.type === 'attribute' || c.type === 'subscript') ?? []
      if (!nodes.length) return []
      // A generic base (`Base[int]`) is its subscripted class; one that is not a repository class is left out, as every subscripted base was.
      const found = await inOpenFile(file, () => Promise.all(nodes.map(async (node): Promise<Base | null> => {
        const sub = node.type === 'subscript', named = sub ? node.childForFieldName('value')! : node
        const symbol = await classAt(file, named.type === 'attribute' ? named.childForFieldName('attribute')! : named)
        return symbol ? { node, symbol } : sub ? null : { node, external: dotted(f, node) }
      })))
      return found.filter((b): b is Base => b !== null)
    })()
    bases.set(id, b)
  }
  return b
}

/** How far a base chain is followed through the workspace: a class, its base, and that base's base. */
const TEST_HOPS = 2
const UNITTEST_BASE = /(^|\.)\w*TestCase$/
/** What a class's bases say: yes when a chain reaches a TestCase, unknown when it leaves the workspace by some other base, no otherwise. */
async function testBase(id: string, hops: number, seen = new Set<string>()): Promise<'yes' | 'no' | 'unknown'> {
  if (seen.has(id)) return 'no'
  seen.add(id)
  const out: Array<'yes' | 'no' | 'unknown'> = []
  for (const b of await basesOf(id)) {
    if (b.symbol) out.push(hops > 0 ? await testBase(b.symbol, hops - 1, seen) : 'no')
    else out.push(UNITTEST_BASE.test(b.external ?? b.node.text) ? 'yes' : 'unknown')
  }
  return out.includes('yes') ? 'yes' : out.includes('unknown') ? 'unknown' : 'no'
}

/**
 * A class whose base chain reaches a TestCase through the workspace is a test case (FR192), and so is a class named *Test or Test* in a test file whose
 * bases leave the workspace; its test* methods are tests and its other members test support. Run once Pyright has resolved the bases.
 */
async function inheritedTestRoles(file: string, f: FileFacts): Promise<void> {
  const testFile = /(^|\/)test_[^/]*\.py$|_test\.py$|(^|\/)tests?\//.test(file)
  const bySymbol = new Map(f.symbols.map((s) => [s.local_id, s]))
  for (const [id, node] of f.classes) {
    if (bySymbol.get(id)!.roles) continue
    const verdict = await testBase(id, TEST_HOPS)
    if (verdict !== 'yes' && !(verdict === 'unknown' && testFile && /Tests?$|^Test/.test(node.childForFieldName('name')!.text))) continue
    bySymbol.get(id)!.roles = ['test_support']
    for (const c of node.childForFieldName('body')?.namedChildren ?? []) {
      const d = c.type === 'decorated_definition' ? c.childForFieldName('definition') ?? c : c
      const s = d.type === 'function_definition' ? bySymbol.get(f.ids.get(d.startIndex)!) : undefined
      if (s) s.roles = /^test/.test(d.childForFieldName('name')!.text) ? ['test'] : ['test_support']
    }
  }
}

/** The methods a class body declares by name, with the node of each name. A static method and a property are not dispatched to, so they are left out. */
async function methodsOf(id: string): Promise<Map<string, { id: string; name: Node }>> {
  const f = await readFacts(fileOf(id)), cls = f.classes.get(id)!, kinds = new Map(f.symbols.map((s) => [s.local_id, s.kind])), out = new Map<string, { id: string; name: Node }>()
  const owner = cls.childForFieldName('name')!.text.replace(/^_+/, '')
  for (const c of cls.childForFieldName('body')?.namedChildren ?? []) {
    const d = c.type === 'decorated_definition' ? c.childForFieldName('definition') ?? c : c
    const mid = f.ids.get(d.startIndex)!
    if (d.type !== 'function_definition' || kinds.get(mid) !== 'method' || decoratedAs(f, c, /^(?:[\w.]+\.)?staticmethod$/)) continue
    const name = d.childForFieldName('name')!
    // A private name (`__x`, not `__x__`) is mangled with its class, so it is never the same name in two classes.
    out.set(name.text.startsWith('__') && !name.text.endsWith('__') ? `_${owner}${name.text}` : name.text, { id: mid, name })
  }
  return out
}

/** The nearest declaration of a method name on each base branch above a class: a base that declares it stops its branch, so a chain links one level at a time. */
async function overriddenIn(id: string, name: string, seen = new Set<string>()): Promise<string[]> {
  const out: string[] = []
  for (const b of await basesOf(id)) {
    if (!b.symbol || seen.has(b.symbol)) continue
    seen.add(b.symbol)
    const own = (await methodsOf(b.symbol)).get(name)
    out.push(...(own ? [own.id] : await overriddenIn(b.symbol, name, seen)))
  }
  return out
}

/** The positional arguments a method accepts after self, as a range: `*args` is unbounded, keyword-only parameters are not counted. */
function arity(fn: Node): { min: number; max: number } {
  let min = 0, max = 0
  for (const p of (fn.childForFieldName('parameters')?.namedChildren ?? []).slice(1)) {
    if (p.type === 'list_splat_pattern') max = Infinity
    else if (p.type === 'keyword_separator') break
    else if (p.type === 'identifier' || p.type === 'typed_parameter') { min++; max++ } else if (p.type === 'default_parameter' || p.type === 'typed_default_parameter') max++
  }
  return { min, max }
}
/** A class that lists `typing.Protocol` (also `Protocol[T]`) among its bases. */
const isProtocol = (f: FileFacts, cls: Node) => (cls.childForFieldName('superclasses')?.namedChildren ?? []).some((b) => /^(?:typing|typing_extensions)\.Protocol$/.test(dotted(f, b.type === 'subscript' ? b.childForFieldName('value')! : b) ?? ''))
type Methods = Map<string, { id: string; name: Node }>
/** Every method a class has, its own and its repository bases' (the nearest declaration of a name wins). */
async function allMethods(id: string, seen = new Set<string>()): Promise<Methods> {
  const out: Methods = new Map()
  if (seen.has(id)) return out
  seen.add(id)
  for (const b of await basesOf(id)) if (b.symbol) for (const [n, m] of await allMethods(b.symbol, seen)) out.set(n, m)
  for (const [n, m] of await methodsOf(id)) out.set(n, m)
  return out
}
let protocolsOf: Promise<Array<{ id: string; methods: Methods }>> | undefined
/**
 * Every Protocol in the repository that is only methods (#1008). A Protocol with a property, an annotated attribute or no method is left out:
 * a class cannot be matched to it by method names alone.
 */
function protocols() {
  return protocolsOf ??= (async () => {
    const out: Array<{ id: string; methods: Methods }> = []
    for (const file of [...pythonFiles].sort()) {
      const f = await readFacts(file)
      for (const [id, cls] of f.classes) {
        if (!isProtocol(f, cls)) continue
        const methods = await methodsOf(id), body = cls.childForFieldName('body')?.namedChildren ?? []
        // shortcut: a Protocol that names another Protocol as a base is matched on its own methods only; widen when one shows up.
        const attributes = body.some((c) => c.type === 'decorated_definition' || (c.type === 'expression_statement' && c.namedChildren[0]?.type !== 'string' && c.namedChildren[0]?.type !== 'ellipsis'))
        if (methods.size && !attributes) out.push({ id, methods })
      }
    }
    return out
  })()
}

/** Every base outside the workspace a class derives from, directly or through its workspace bases. */
async function ancestry(id: string, seen = new Set<string>()): Promise<string[]> {
  if (seen.has(id)) return []
  seen.add(id)
  const out: string[] = []
  for (const b of await basesOf(id)) out.push(...(b.symbol ? await ancestry(b.symbol, seen) : b.external ? [b.external] : []))
  return out
}

const packageUse = new Map<string, Promise<boolean>>()
/** Whether any file imports a package, so a repository that never names it pays no Pyright request for that package's rules. */
function importsPackage(pkg: RegExp): Promise<boolean> {
  let p = packageUse.get(pkg.source)
  if (!p) { p = Promise.all([...pythonFiles].map(readFacts)).then((all) => all.some((f) => [...imported(f).values()].some((v) => pkg.test(v)))); packageUse.set(pkg.source, p) }
  return p
}

const positional = (call: Node) => call.childForFieldName('arguments')?.namedChildren.filter((c) => !['keyword_argument', 'comment', 'list_splat', 'dictionary_splat'].includes(c.type)) ?? []
const calleeName = (call: Node) => { const fn = call.childForFieldName('function')!; return fn.type === 'attribute' ? fn.childForFieldName('attribute')! : fn }

// ---- Pulumi (A8, A25): the resources a program constructs, related to the resources they read and depend on ----
const PULUMI_BASE = /^pulumi\.(CustomResource|ComponentResource|ProviderResource)$|^pulumi_\w+\./
/** A string literal as written between its quotes, so `f"{name}-content"` reads `{name}-content`; any other expression as written. */
const asWritten = (n: Node) => (n.type === 'string' ? n.children.filter((c) => c.type !== 'string_start' && c.type !== 'string_end').map((c) => c.text).join('') : n.text)
const resourcesByFile = new Map<string, Promise<Map<number, Sym>>>()
/** A call that may construct a resource. A class whose name ends in Args holds a resource's arguments; it is not a resource. */
function resourceCandidate(c: Node): boolean { return !!positional(c).length && calleeName(c).type === 'identifier' && /^[A-Z]/.test(calleeName(c).text) && !/Args(Dict)?$/.test(calleeName(c).text) }
/**
 * The resources a file constructs, by the start of each call: a class of a provider package (`pulumi_aws`, `pulumi_random`...) named
 * through the imports, so no package need be installed, or a workspace class deriving from a Pulumi resource. Each is named as its URN
 * and the TypeScript rules name it, type then name (`aws.s3.Bucket::logs`), a workspace class's type being the class's own name.
 */
function resourcesIn(file: string): Promise<Map<number, Sym>> {
  let r = resourcesByFile.get(file)
  if (!r) {
    r = (async () => {
      const out = new Map<number, Sym>()
      if (!(await importsPackage(/^pulumi/))) return out
      const f = await readFacts(file)
      const candidates = f.tree.rootNode.descendantsOfType('call').filter(resourceCandidate)
      const tokens = await inOpenFile(file, () => Promise.all(candidates.map(async (call) => {
        const via = dotted(f, call.childForFieldName('function')!)
        if (via?.startsWith('pulumi_')) return via.slice('pulumi_'.length)
        const cls = await classAt(file, calleeName(call))
        return cls && (await ancestry(cls)).some((b) => PULUMI_BASE.test(b)) ? (await readFacts(fileOf(cls))).classes.get(cls)!.childForFieldName('name')!.text : undefined
      })))
      for (const [k, call] of candidates.entries()) {
        const token = tokens[k], name = asWritten(positional(call)[0]!)
        if (token) out.set(call.startIndex, { local_id: `${file}#resource#${token}::${name}#${f.at[call.startIndex]}`, path: file, kind: 'resource', name, qualified_name: `${moduleOf(file)}:${token}::${name}`, range: rangeOf(f, call), signature: `resource "${token}"` })
      }
      return out
    })()
    resourcesByFile.set(file, r)
  }
  return r
}

/** The resource a name holds, when Pyright finds it assigned the call that constructs one; the file must be open. */
async function resourceNamed(file: string, name: Node): Promise<string | undefined> {
  for (const l of ((await definitionsOf(file, name)) ?? []).filter(inRepository)) {
    const at = path.relative(workspace, l.file), def = (await readFacts(at)).tree.rootNode.descendantForPosition({ row: l.start.line, column: l.start.character })
    const assignment = def?.parent
    const right = assignment?.type === 'assignment' && assignment.childForFieldName('left')!.equals(def!) ? assignment.childForFieldName('right') : null
    const resource = right?.type === 'call' ? (await resourcesIn(at)).get(right.startIndex) : undefined
    if (resource) return resource.local_id
  }
  return undefined
}

/** A resource references each resource whose outputs its arguments read, and depends on each its options' `depends_on` names. */
async function resourceFacts(file: string, f: FileFacts, call: Node, source: string): Promise<unknown[]> {
  const first = positional(call)[0]!, reads: Array<[Node, 'references' | 'depends_on']> = []
  for (const a of call.childForFieldName('arguments')!.namedChildren) {
    if (a.equals(first) || a.type === 'comment') continue
    const value = a.type === 'keyword_argument' ? a.childForFieldName('value')! : a
    const options = a.type === 'keyword_argument' ? a.childForFieldName('name')!.text === 'opts' : value.type === 'call' && calleeName(value).text.endsWith('ResourceOptions')
    if (!options) reads.push([value, 'references'])
    else for (const k of value.type === 'call' ? value.childForFieldName('arguments')?.namedChildren ?? [] : []) if (k.type === 'keyword_argument' && k.childForFieldName('name')!.text === 'depends_on') reads.push([k.childForFieldName('value')!, 'depends_on'])
  }
  const out: unknown[] = []
  for (const [node, type] of reads) {
    // A name read, not a member or keyword name: `logs` in `logs.arn`, never `arn`.
    const names = (node.type === 'identifier' ? [node] : node.descendantsOfType('identifier')).filter((n) => !(n.parent?.type === 'attribute' && n.parent.childForFieldName('attribute')!.equals(n)) && !(n.parent?.type === 'keyword_argument' && n.parent.childForFieldName('name')!.equals(n)))
    const targets = await Promise.all(names.map((n) => resourceNamed(file, n)))
    for (const [k, n] of names.entries()) {
      const target = targets[k]
      if (!target || target === source) continue
      // The site is the output read, such as `logs.arn`, short of a method called on it.
      let site = n
      while (site.parent?.type === 'attribute' && site.parent.childForFieldName('object')!.equals(site) && !(site.parent.parent?.type === 'call' && site.parent.parent.childForFieldName('function')!.equals(site.parent))) site = site.parent
      out.push({ type, origin: 'framework_adapter', source: { symbol: source }, site: { path: file, range: rangeOf(f, site) }, resolution: 'resolved', target: { symbol: target } })
    }
  }
  return out
}

// ---- Tables (A9): SQLAlchemy and Django entity-to-table mappings, in the shapes the Entity Framework rules give ----
/** One mapping: an entity (a class, or the name a Table is assigned to), the construct that maps it, and its table or why none is known. */
type Mapping = { entity: string; file: string; site: Node; rule: string } & ({ table: string; inferred?: string } | { why: string })
const DJANGO_MODEL = new Set(['django.db.models.Model', 'django.db.models.base.Model'])
const literal = (n: Node): { table: string } | { why: string } => { const table = stringLiteral(n); return table === null ? { why: 'the table name is not a string literal' } : { table } }
/** SQLAlchemy Core's `Table("name", metadata, ...)`: a callee named Table with the name and at least a metadata or a column after it. */
// shortcut: the callee is not checked to be SQLAlchemy's; check the imports if another library's two-argument Table turns up.
const tableCall = (n: Node | null) => (n?.type === 'call' && calleeName(n).text === 'Table' && positional(n).length >= 2 ? literal(positional(n)[0]!) : undefined)
/** What a class body assigns, by name: `__tablename__`, or `db_table` in a Django Meta. */
function assigned(cls: Node): Map<string, Node> {
  const out = new Map<string, Node>()
  for (const s of cls.childForFieldName('body')?.namedChildren ?? []) {
    const a = s.type === 'expression_statement' ? s.namedChildren[0] : undefined
    const left = a?.type === 'assignment' ? a.childForFieldName('left') : null, right = a?.type === 'assignment' ? a.childForFieldName('right') : null
    if (left?.type === 'identifier' && right) out.set(left.text, right)
  }
  return out
}
/** Django's app label for a model in an app's models.py or models/ package: the name of the directory that holds it. */
// shortcut: only classes in a models module are tried as Django models, so a model declared elsewhere is missed; widen if one shows up.
const appLabel = (file: string) => /(?:^|\/)([^/]+)\/models(?:\.py|\/.+\.py)$/.exec(file)?.[1]

/** A Django model's table: Meta.db_table, else `<app_label>_<model>`. An abstract model has none; a proxy shares its parent's, through inherits. */
async function djangoTable(file: string, id: string, cls: Node, app: string): Promise<Mapping | undefined> {
  const meta = cls.childForFieldName('body')?.namedChildren.find((c) => c.type === 'class_definition' && c.childForFieldName('name')!.text === 'Meta')
  const options = meta ? assigned(meta) : new Map<string, Node>()
  if (options.get('abstract')?.text === 'True' || options.get('proxy')?.text === 'True') return undefined
  if (!(await ancestry(id)).some((b) => DJANGO_MODEL.has(b))) return undefined
  const dbTable = options.get('db_table'), label = options.get('app_label'), name = cls.childForFieldName('name')!
  if (dbTable) return { entity: id, file, site: dbTable.parent!, rule: 'db_table', ...literal(dbTable) }
  if (label?.type === 'string') return { entity: id, file, site: name, rule: 'django_convention', table: `${stringValue(label)}_${name.text.toLowerCase()}` }
  return { entity: id, file, site: name, rule: 'django_convention', table: `${app}_${name.text.toLowerCase()}`, inferred: 'Django names the table <app_label>_<model>; the app label is taken as the directory that holds the models, and an app config may set another' }
}

/** A SQLModel class declared `table=True` (#1007) is a table named `__tablename__`, else the lower-cased class name, as SQLModel names it. */
async function sqlmodelTable(file: string, id: string, cls: Node): Promise<Mapping | undefined> {
  const flag = cls.childForFieldName('superclasses')?.namedChildren.find((a) => a.type === 'keyword_argument' && a.childForFieldName('name')!.text === 'table')
  if (flag?.childForFieldName('value')?.text !== 'True' || !(await ancestry(id)).includes('sqlmodel.SQLModel')) return undefined
  const name = cls.childForFieldName('name')!
  return { entity: id, file, site: name, rule: 'sqlmodel_convention', table: name.text.toLowerCase() }
}

/**
 * Every entity-to-table mapping in the repository. A table is one symbol, declared at its first mapping site in path order, and a
 * mapping may sit in another file than that site, so these are workspace facts. A declarative class without `__tablename__` that
 * inherits a mapped class shares its table (single-table inheritance) and is reported through the inherits relationship alone.
 */
async function tables(): Promise<{ symbols: Sym[]; relationships: unknown[] }> {
  const files = [...pythonFiles].sort(), django = await importsPackage(/^django(\.|$)/)
  const variables: Sym[] = [], mappings: Mapping[] = []
  // Where a module-level name is assigned a Table, so a class's `__table__ = orders` finds it.
  const tableAt = new Map<string, { table: string } | { why: string }>()
  for (const file of files) {
    const f = await readFacts(file)
    for (const a of f.tree.rootNode.descendantsOfType('assignment')) {
      const left = a.childForFieldName('left')!, right = a.childForFieldName('right'), table = tableCall(right)
      if (left.type !== 'identifier' || !table || a.parent?.parent?.type !== 'module') continue
      const id = `${file}#${a.startIndex}`
      variables.push({ local_id: id, path: file, kind: 'variable', name: left.text, qualified_name: `${moduleOf(file)}:${left.text}`, range: rangeOf(f, a), signature: null })
      mappings.push({ entity: id, file, site: right!, rule: 'table', ...table })
      tableAt.set(`${file}:${left.startPosition.row}:${left.startPosition.column}`, table)
    }
  }
  const tableNamed = (file: string, n: Node) => inOpenFile(file, async () => {
    for (const l of (n.type === 'identifier' ? (await definitionsOf(file, n)) ?? [] : []).filter(inRepository)) {
      const table = tableAt.get(`${path.relative(workspace, l.file)}:${l.start.line}:${l.start.character}`)
      if (table) return table
    }
    return { why: 'the table is not a Table(...) assigned to a module-level name' }
  })
  for (const file of files) {
    const f = await readFacts(file), app = django ? appLabel(file) : undefined
    for (const [id, cls] of f.classes) {
      const own = assigned(cls), tablename = own.get('__tablename__'), table = own.get('__table__')
      const m: Mapping | undefined = tablename ? { entity: id, file, site: tablename.parent!, rule: 'tablename', ...literal(tablename) }
        : table ? { entity: id, file, site: table.parent!, rule: 'table_attribute', ...(tableCall(table) ?? await tableNamed(file, table)) }
        : (await sqlmodelTable(file, id, cls)) ?? (app ? await djangoTable(file, id, cls, app) : undefined)
      if (m) mappings.push(m)
    }
  }
  mappings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.site.startIndex - b.site.startIndex))
  const symbols: Sym[] = [...variables], relationships: unknown[] = [], declared = new Set<string>()
  for (const m of mappings) {
    const site = { path: m.file, range: rangeOf(await readFacts(m.file), m.site) }
    if ('why' in m) { relationships.push({ type: 'maps_to', origin: 'framework_adapter', source: { symbol: m.entity }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: m.rule, why: m.why } }); continue }
    const table = `fw#table#${m.table}`
    if (!declared.has(table)) { declared.add(table); symbols.push({ local_id: table, path: m.file, kind: 'table', name: m.table, qualified_name: m.table, range: site.range, signature: null }) }
    relationships.push({ type: 'maps_to', origin: 'framework_adapter', source: { symbol: m.entity }, site, resolution: 'resolved', target: { symbol: table }, detail: { rule: m.rule, ...(m.inferred ? { inferred: m.inferred } : {}) } })
    symbols.push(...(await columnMembers(m)))
  }
  return { symbols, relationships }
}

/**
 * The columns a mapped class's body declares (#659), as `field` symbols named as the database names them, so the ORM comparison of `get_table_reach` can
 * set them against the migrated schema. SQLAlchemy: `x = Column(...)` and `x: Mapped[T] = mapped_column(...)`, named by a leading string literal or `name=`.
 * Django: a field class ending in `Field` (and `ForeignKey`), named by `db_column`, a foreign key's `<name>_id`; a `ManyToManyField` has no column, and neither has a
 * `relationship(...)`. A name or call this does not read is left out, and Django's implicit `id` has no line to cite.
 */
async function columnMembers(m: Mapping): Promise<Sym[]> {
  const f = await readFacts(m.file), cls = f.classes.get(m.entity), owner = f.symbols.find((s) => s.local_id === m.entity)
  if (!cls || !owner || 'why' in m) return []
  const django = m.rule === 'db_table' || m.rule === 'django_convention'
  const out: Sym[] = []
  for (const s of cls.childForFieldName('body')?.namedChildren ?? []) {
    const a = s.type === 'expression_statement' ? s.namedChildren[0] : undefined
    const left = a?.type === 'assignment' ? a.childForFieldName('left') : null, right = a?.type === 'assignment' ? a.childForFieldName('right') : null
    if (left?.type !== 'identifier' || right?.type !== 'call') continue
    const callee = calleeName(right).text, first = stringLiteral(positional(right)[0]), db = stringLiteral(keyword(right, django ? 'db_column' : 'name'))
    let column: string | undefined
    if (django) {
      if (callee === 'ManyToManyField' || !/Field$|^ForeignKey$/.test(callee)) continue
      column = db ?? (/^(ForeignKey|OneToOneField)$/.test(callee) ? `${left.text}_id` : left.text)
    } else {
      if (callee !== 'Column' && callee !== 'mapped_column') continue
      column = db ?? first ?? left.text
    }
    out.push({ local_id: `${m.entity}#column#${column}`, path: m.file, kind: 'field', name: column, qualified_name: `${owner.qualified_name}.${column}`, range: rangeOf(f, s), signature: `${callee} ${left.text}` })
  }
  return out
}

// ---- Migrations (#609): Alembic revisions, read as the schema changes the SQL reader reports ----
async function migrations(): Promise<{ symbols: Sym[]; relationships: unknown[] }> {
  const symbols: Sym[] = [], relationships: unknown[] = []
  const read: Array<{ file: string; found: NonNullable<ReturnType<typeof alembicFacts>>; range: ReturnType<typeof ranger> }> = []
  // The first revision that creates a table declares its symbol; every revision's change to the table is an edge to it, wherever the revision is (#659).
  const declared = new Map<string, string>()
  for (const file of [...pythonFiles].sort()) {
    if (!/(^|\/)versions\//.test(file)) continue
    const f = await readFacts(file), found = alembicFacts(f.tree.rootNode)
    if (!found) continue
    const range = ranger(f.text)
    read.push({ file, found, range })
    for (const op of found.ops) if (op.op === 'create_table' && !declared.has(op.table.toLowerCase())) {
      const id = `fw#migration#table#${op.table}`
      declared.set(op.table.toLowerCase(), id)
      symbols.push({ local_id: id, path: file, kind: 'table', name: op.table.split('.').at(-1)!, qualified_name: op.table, range: range(op.at), signature: null })
    }
  }
  for (const { file, found, range } of read) {
    const out = schemaFacts(found.ops, { file, source: 'alembic', range, origin: 'framework_adapter', revision: found.revision, down: found.down, tableOf: (t) => declared.get(t.toLowerCase()), localId: (kind, name) => `fw#migration#${file}#${kind}#${name}` })
    symbols.push(...(out.symbols as Sym[]))
    relationships.push(...out.relationships)
  }
  return { symbols, relationships }
}

// ---- Entry points (A9, A7): FastAPI, Flask and Django routes and Celery tasks, in the shapes the ASP.NET Core and hosted-service rules give ----
/** What routes or tasks hang off: an application, a router, a blueprint, a URLconf module, or a Celery app; `own` is its own prefix, null when not a literal. */
type Container = { kind: 'fastapi' | 'router' | 'flask' | 'blueprint' | 'urls' | 'celery' | 'registry'; own: string | null; file: string }
/** What each framework constructor makes, by the dotted path its file's imports give the callee, and the argument that holds its prefix. */
const CONSTRUCTORS = new Map<string, { kind: Container['kind']; prefix?: string }>([
  ['fastapi.FastAPI', { kind: 'fastapi' }], ['fastapi.APIRouter', { kind: 'router', prefix: 'prefix' }], ['fastapi.routing.APIRouter', { kind: 'router', prefix: 'prefix' }],
  ['flask.Flask', { kind: 'flask' }], ['flask.Blueprint', { kind: 'blueprint', prefix: 'url_prefix' }], ['celery.Celery', { kind: 'celery' }],
])
/** A decorator such as `@mcp.tool()` or `@app.command()` on an object a package made registers the function with that framework, which calls it: an entry point.
 *  shortcut: a fixed list of registering names, and a wrapping decorator of the same name on such an object counts too; extend the list for another framework. */
const REGISTER_NAMES = 'tool|resource|prompt|command|group|on|on_event|event|listener|subscribe|handler|callback|middleware|errorhandler|exception_handler'
const REGISTERS = new RegExp(`^(${REGISTER_NAMES})$`), REGISTERING_DECORATOR = new RegExp(`^@\\s*[\\w.]+\\.(${REGISTER_NAMES})\\b`)
/** Flask and FastAPI decorators that register a function with the application, which calls it: error handlers and request hooks (#988). */
const APP_HOOKS = new Set(['errorhandler', 'app_errorhandler', 'exception_handler', 'before_request', 'after_request', 'teardown_request', 'teardown_appcontext', 'before_app_request', 'after_app_request'])
const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'])
/** An endpoint as the ASP.NET Core rules name it: `<int:id>`, `<id>` and a path converter become `{id:int}`, `{id}` and the catch-all `{*rest}`, slashes single and trimmed. */
function endpointOf(verb: string, route: string): string {
  const path = route.replace(/<(?:(\w+):)?(\w+)>/g, (_, conv: string | undefined, name: string) => (conv === 'path' ? `{*${name}}` : conv ? `{${name}:${conv}}` : `{${name}}`))
    .replace(/\{(\w+):path\}/g, '{*$1}').replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
  return `${verb} ${path || '/'}`
}
/** A file's module-level `NAME = "literal"` assignments. */
const moduleStrings = (f: { tree: { rootNode: Node } }) => new Map(f.tree.rootNode.namedChildren.flatMap((s) => {
  const a = s.type === 'expression_statement' ? s.namedChildren[0] : undefined, left = a?.type === 'assignment' ? a.childForFieldName('left') : null, value = stringLiteral(a?.childForFieldName('right'))
  return left?.type === 'identifier' && value !== null ? [[left.text, value] as const] : []
}))
const keyword = (call: Node, name: string) => call.childForFieldName('arguments')?.namedChildren.find((a) => a.type === 'keyword_argument' && a.childForFieldName('name')!.text === name)?.childForFieldName('value') ?? undefined
/** A prefix argument: undefined when absent, null when not a literal. */
const prefixOf = (n: Node | undefined) => (n === undefined ? undefined : stringLiteral(n))
/** The name Pyright is asked about for a name or a member access. */
const lastName = (n: Node) => (n.type === 'attribute' ? n.childForFieldName('attribute')! : n)

type Route = { container: Container; file: string; site: Node; rule: string; route: string; inferred?: string; targets: Array<{ verb: string; handler: string }>; why?: string }
type Mount = { parent: Container; child: Container; prefix: string | null | undefined }
type Mounted = { path: string; inferred?: string } | { why: string }

/**
 * Every route and task in the repository. A route exposes its handler as `VERB path`, its path joined from every include_router,
 * register_blueprint or include() that mounts its router, blueprint or URLconf; a router or blueprint that nothing the rules read mounts
 * is taken as mounted at the root, and says so. A Django view serves every verb (ANY), except a class-based view with methods named for
 * verbs, which Django dispatches each verb to. A Celery task is a job that runs its function.
 */
async function entryPoints(): Promise<{ symbols: Sym[]; relationships: unknown[] }> {
  const files = [...pythonFiles].sort()
  if (!(await importsPackage(/^(fastapi|flask|django|celery|graphene)(\.|$)/)) && !(await Promise.all(files.map(readFacts))).some((f) => f.tree.rootNode.descendantsOfType('decorator').some((d) => REGISTERING_DECORATOR.test(d.text)))) return { symbols: [], relationships: [] }
  // Each framework object by where its name is assigned, as Pyright reports a definition: `file:line:column`.
  const containers = new Map<string, Container>(), urlconfs = new Map<string, Container>(), roots = new Set<string>()
  for (const file of files) {
    const f = await readFacts(file)
    for (const a of f.tree.rootNode.descendantsOfType('assignment')) {
      const left = a.childForFieldName('left')!, right = a.childForFieldName('right')
      const callee = right?.type === 'call' ? dotted(f, right.childForFieldName('function')!) : undefined
      // An object a package outside the repository makes (`FastMCP("x")`) may register functions by decorator.
      const made = callee === undefined ? undefined : CONSTRUCTORS.get(callee) ?? (moduleFile(callee.split('.').slice(0, -1).join('.')) ? undefined : { kind: 'registry' as const, prefix: undefined })
      const own = made?.prefix ? prefixOf(keyword(right!, made.prefix)) : undefined
      if (left.type === 'identifier' && made) containers.set(`${file}:${left.startPosition.row}:${left.startPosition.column}`, { kind: made.kind, own: own === undefined ? '' : own, file })
    }
    const root = f.constants.get('ROOT_URLCONF'), rootFile = root ? moduleFile(root) : null
    if (rootFile) roots.add(rootFile)
  }
  const containerAt = async (file: string, n: Node) => {
    for (const l of ((await definitionsOf(file, lastName(n))) ?? []).filter(inRepository)) {
      const c = containers.get(`${path.relative(workspace, l.file)}:${l.start.line}:${l.start.character}`)
      if (c) return c
    }
    return undefined
  }
  const declarationOf = async (file: string, n: Node) => (await Promise.all(((await definitionsOf(file, lastName(n))) ?? []).map(declaredAt))).find((id) => id)
  /** The module-level `name = ...` a name resolves to in the repository (a Django signal is such a variable, which has no symbol of its own). */
  const variableOf = async (file: string, n: Node): Promise<Sym | undefined> => {
    for (const l of ((await definitionsOf(file, lastName(n))) ?? []).filter(inRepository)) {
      const rel = path.relative(workspace, l.file), df = await readFacts(rel)
      const a = df.tree.rootNode.namedChildren.flatMap((c) => c.type === 'expression_statement' ? c.namedChildren : []).find((c) => c.type === 'assignment' && c.childForFieldName('left')?.type === 'identifier' && c.childForFieldName('left')!.startPosition.row === l.start.line && c.childForFieldName('left')!.startPosition.column === l.start.character)
      if (a) return { local_id: `${rel}#${a.startIndex}`, path: rel, kind: 'variable', name: a.childForFieldName('left')!.text, qualified_name: `${moduleOf(rel)}:${a.childForFieldName('left')!.text}`, range: rangeOf(df, a), signature: null }
    }
    return undefined
  }
  /** A Django view's handlers: a class's own methods named for verbs, each for its verb, else the class or function for every verb. */
  const viewTargets = async (id: string) => {
    const f = await readFacts(fileOf(id)), view = f.symbols.find((s) => s.local_id === id)!
    const own = f.classes.has(id) ? f.symbols.filter((s) => s.kind === 'method' && HTTP_VERBS.has(s.name) && s.qualified_name === `${view.qualified_name}.${s.name}`) : []
    return own.length ? own.map((s) => ({ verb: s.name.toUpperCase(), handler: s.local_id })) : [{ verb: 'ANY', handler: id }]
  }

  const routes: Route[] = [], mounts: Mount[] = [], includes: Array<{ parent: Container; file: string; prefix: string | null }> = [], jobs: Array<{ file: string; site: Node; rule: string; fn: Sym }> = [], handlers: Array<{ file: string; site: Node; fn: Sym; signal: string; target?: string; variable?: Sym }> = []
  for (const file of files) {
    const f = await readFacts(file)
    const fn = (def: Node) => f.symbols.find((s) => s.local_id === f.ids.get(def.startIndex))!
    const decorators = f.tree.rootNode.descendantsOfType('decorated_definition').filter((d) => d.childForFieldName('definition')!.type === 'function_definition')
      .flatMap((d) => d.namedChildren.filter((c) => c.type === 'decorator').map((c) => ({ def: d.childForFieldName('definition')!, expr: c.namedChildren[0]! })))
    const registrations = f.tree.rootNode.descendantsOfType('call').filter((c) => c.childForFieldName('function')!.type === 'attribute' && ['include_router', 'register_blueprint'].includes(calleeName(c).text) && positional(c).length)
    const patterns = f.tree.rootNode.namedChildren.flatMap((s) => {
      const a = s.type === 'expression_statement' ? s.namedChildren[0] : undefined
      const right = a?.type === 'assignment' || a?.type === 'augmented_assignment' ? a.childForFieldName('right') : null
      return a?.childForFieldName('left')?.text === 'urlpatterns' && right?.type === 'list' ? right.namedChildren.filter((p) => p.type === 'call' && ['django.urls.path', 'django.urls.re_path'].includes(dotted(f, p.childForFieldName('function')!) ?? '')) : []
    })
    // A task named by dotted string in a beat schedule (`CELERY_BEAT_SCHEDULE = {"x": {"task": "pkg.mod.fn"}}`, `conf.beat_schedule`) is run by Celery (#1011).
    const beats = f.tree.rootNode.descendantsOfType('assignment').filter((a) => /(^|\.)(CELERY_BEAT_SCHEDULE|beat_schedule)$/.test(a.childForFieldName('left')!.text) && a.childForFieldName('right')?.type === 'dictionary')
      .flatMap((a) => a.childForFieldName('right')!.descendantsOfType('pair').filter((p) => stringLiteral(p.childForFieldName('key')) === 'task' && stringLiteral(p.childForFieldName('value'))))
    if (!decorators.length && !registrations.length && !patterns.length && !beats.length) continue
    await inOpenFile(file, async () => {
      for (const { def, expr } of decorators) {
        const call = expr.type === 'call' ? expr : null, callee = call ? call.childForFieldName('function')! : expr
        if (dotted(f, callee) === 'celery.shared_task') { jobs.push({ file, site: expr, rule: 'shared_task', fn: fn(def) }); continue }
        if (/^django\.dispatch(\.dispatcher)?\.receiver$/.test(dotted(f, callee) ?? '')) {
          jobs.push({ file, site: expr, rule: 'django_receiver', fn: fn(def) })
          // The receiver handles each signal it names (`@receiver(sig)`, `@receiver([a, b])`): the signal's declaration when the repository has it.
          const arg = call ? positional(call)[0] : undefined
          for (const s of arg?.type === 'list' || arg?.type === 'tuple' ? arg.namedChildren : arg ? [arg] : []) if (s.type === 'identifier' || s.type === 'attribute') handlers.push({ file, site: expr, fn: fn(def), signal: s.text, target: await declarationOf(file, s), variable: await variableOf(file, s) })
          continue
        }
        const method = callee.type === 'attribute' ? callee.childForFieldName('attribute')!.text : ''
        const routeish = method === 'task' || method === 'route' || method === 'api_route' || HTTP_VERBS.has(method)
        if (!routeish && !REGISTERS.test(method) && !APP_HOOKS.has(method)) continue
        const container = await containerAt(file, callee.childForFieldName('object')!)
        if (container?.kind === 'celery' && method === 'task') { jobs.push({ file, site: expr, rule: 'celery_task', fn: fn(def) }); continue }
        if (APP_HOOKS.has(method) && container && ['flask', 'blueprint', 'fastapi', 'router'].includes(container.kind)) { jobs.push({ file, site: expr, rule: 'registration_decorator', fn: fn(def) }); continue }
        if (container?.kind === 'registry') { if (REGISTERS.test(method)) jobs.push({ file, site: expr, rule: 'registration_decorator', fn: fn(def) }); continue }
        if (!routeish || !call || method === 'task' || !container || container.kind === 'celery') continue
        // A path that is a name is a route all the same: the module constant's string, else the name in braces. Other expressions stay unread.
        const arg = positional(call)[0], named = arg?.type === 'identifier' || arg?.type === 'attribute', constant = arg?.type === 'identifier' ? moduleStrings(f).get(arg.text) : undefined
        const route = stringLiteral(arg) ?? constant ?? (named ? `{${arg!.text}}` : null)
        const inferred = constant !== undefined ? 'the route path is a module constant' : named ? 'the route path is a name the rules cannot resolve' : undefined
        const methods = keyword(call, 'methods')
        const listed = methods ? (['list', 'tuple', 'set'].includes(methods.type) ? methods.namedChildren.filter((c) => c.type !== 'comment').map(stringLiteral) : [null]) : []
        const verbs = HTTP_VERBS.has(method) ? [method] : listed.length ? listed : ['GET']
        const why = route === null ? 'the route is not a string literal' : verbs.includes(null) ? 'the methods are not string literals' : undefined
        routes.push({ container, file, site: expr, rule: container.kind === 'flask' || container.kind === 'blueprint' ? 'flask_route' : 'fastapi_route', route: route ?? '', ...(inferred ? { inferred } : {}), targets: verbs.map((v) => ({ verb: (v ?? '').toUpperCase(), handler: fn(def).local_id })), ...(why ? { why } : {}) })
      }
      for (const b of beats) {
        const name = stringLiteral(b.childForFieldName('value'))!, at = name.lastIndexOf('.'), target = at > 0 ? moduleFile(name.slice(0, at)) : null
        const sym = target ? (await readFacts(target)).symbols.find((s) => s.kind === 'function' && s.qualified_name === `${moduleOf(target!)}:${name.slice(at + 1)}`) : undefined
        if (sym) jobs.push({ file, site: b, rule: 'celery_beat_schedule', fn: sym })
      }
      for (const call of registrations) {
        const callee = call.childForFieldName('function')!
        const [parent, child] = [await containerAt(file, callee.childForFieldName('object')!), await containerAt(file, positional(call)[0]!)]
        if (parent && child) mounts.push({ parent, child, prefix: prefixOf(keyword(call, calleeName(call).text === 'include_router' ? 'prefix' : 'url_prefix')) })
      }
      if (!patterns.length) return
      const urls: Container = { kind: 'urls', own: '', file }
      urlconfs.set(file, urls)
      for (const p of patterns) {
        const [route, view] = positional(p), regex = dotted(f, p.childForFieldName('function')!) === 'django.urls.re_path'
        if (!route || !view) continue
        if (view.type === 'call' && dotted(f, view.childForFieldName('function')!) === 'django.urls.include') {
          const module = stringLiteral(positional(view)[0]), included = module ? moduleFile(module) : null
          if (included) includes.push({ parent: urls, file: included, prefix: stringLiteral(route) })
          continue
        }
        // `Detail.as_view()` routes to the class it is called on.
        const callee = view.type === 'call' ? view.childForFieldName('function')! : null
        const id = await declarationOf(file, callee?.type === 'attribute' && lastName(callee).text === 'as_view' ? callee.childForFieldName('object')! : view)
        if (!id) continue
        const why = regex ? 're_path takes a regular expression, which the rules do not read as a route' : stringLiteral(route) === null ? 'the route is not a string literal' : undefined
        routes.push({ container: urls, file, site: p, rule: regex ? 'django_re_path' : 'django_path', route: stringLiteral(route) ?? '', targets: await viewTargets(id), ...(why ? { why } : {}) })
      }
    })
  }
  for (const i of includes) { const child = urlconfs.get(i.file); if (child) mounts.push({ parent: i.parent, child, prefix: i.prefix }) }

  const unmounted = 'no include_router or register_blueprint the rules read mounts it, so it is taken as mounted at the root'
  const mountedAt = (c: Container, seen: Container[] = []): Mounted[] => {
    if (seen.includes(c)) return []
    const by = mounts.filter((m) => m.child === c)
    if (!by.length) {
      if (c.own === null) return [{ why: 'a route prefix is not a string literal' }]
      if (c.kind === 'urls') return roots.size && !roots.has(c.file) ? [{ why: 'no include() the rules read reaches this URLconf, and ROOT_URLCONF names another' }] : [{ path: '' }]
      return [c.kind === 'router' || c.kind === 'blueprint' ? { path: c.own, inferred: unmounted } : { path: c.own }]
    }
    return by.flatMap((m) => mountedAt(m.parent, [...seen, c]).map((p): Mounted => {
      // register_blueprint's url_prefix replaces the blueprint's own; include_router's goes before the router's.
      const own = c.kind === 'blueprint' && m.prefix !== undefined ? '' : c.own
      return 'why' in p ? p : m.prefix === null || own === null ? { why: 'a route prefix is not a string literal' } : { ...p, path: `${p.path}/${m.prefix ?? ''}/${own}` }
    }))
  }

  const symbols: Sym[] = [], relationships: unknown[] = [], declared = new Set<string>(), related = new Set<string>()
  const declare = (sym: Sym) => { if (!declared.has(sym.local_id)) { declared.add(sym.local_id); symbols.push(sym) } }
  const relate = (fact: object) => { const k = JSON.stringify(fact); if (!related.has(k)) { related.add(k); relationships.push(fact) } }
  for (const r of routes) {
    const site = { path: r.file, range: rangeOf(await readFacts(r.file), r.site) }
    for (const m of r.why ? [{ why: r.why }] : mountedAt(r.container)) {
      for (const t of r.targets) {
        if ('why' in m) { relate({ type: 'exposes', origin: 'framework_adapter', source: { symbol: t.handler }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: r.rule, why: m.why } }); continue }
        const endpoint = endpointOf(t.verb, `${m.path}/${r.route}`), id = `fw#endpoint#${endpoint}`
        declare({ local_id: id, path: r.file, kind: 'endpoint', name: endpoint, qualified_name: endpoint, range: site.range, signature: null })
        relate({ type: 'exposes', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: t.handler }, detail: { rule: r.rule, ...((r.inferred ?? m.inferred) ? { inferred: r.inferred ?? m.inferred } : {}) } })
      }
    }
  }
  for (const j of jobs) {
    const site = { path: j.file, range: rangeOf(await readFacts(j.file), j.site) }, id = `fw#job#${j.fn.qualified_name}`
    declare({ local_id: id, path: j.fn.path, kind: 'job', name: j.fn.name, qualified_name: j.fn.qualified_name, range: j.fn.path === j.file ? site.range : j.fn.range, signature: null })
    relate({ type: 'runs', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: j.fn.local_id }, detail: { rule: j.rule } })
  }
  for (const h of handlers) {
    const site = { path: h.file, range: rangeOf(await readFacts(h.file), h.site) }, detail = { rule: 'django_receiver' }
    if (h.variable) declare(h.variable)
    const target = h.target ?? h.variable?.local_id
    relate(target ? { type: 'handles', origin: 'framework_adapter', source: { symbol: h.fn.local_id }, site, resolution: 'resolved', target: { symbol: target }, detail }
      : { type: 'handles', origin: 'framework_adapter', source: { symbol: h.fn.local_id }, site, resolution: 'unresolved', reason: 'not_indexed', detail: { ...detail, why: `the signal ${h.signal} is not declared in the repository` } })
  }
  // Graphene (#1175): `graphene.Schema(query=Q, mutation=M, subscription=S)` names the roots; each field a root class assigns from a graphene
  // call is an operation `graphql <kind> <field>`, exposed by `Op.mutate` for `Op.Field()`, else by the `resolver=` or `resolve_<field>`.
  const camel = (n: string) => n.split('_').map((x, i) => (i === 0 ? x : x ? x[0]!.toUpperCase() + x.slice(1).toLowerCase() : '_')).join('')
  /** The method a class defines, else the first a base class defines (bases left to right, through the imports, depth-capped). */
  const methodOf = async (id: string, name: string, depth = 0, seen = new Set<string>()): Promise<string | undefined> => {
    const f = await readFacts(fileOf(id)), cls = f.symbols.find((x) => x.local_id === id), node = f.classes.get(id)
    if (!cls || !node || seen.has(id) || depth > 8) return undefined
    seen.add(id)
    const own = f.symbols.find((x) => x.kind === 'method' && x.qualified_name === `${cls.qualified_name}.${name}`)?.local_id
    if (own) return own
    return inOpenFile(fileOf(id), async () => {
      for (const b of node.childForFieldName('superclasses')?.namedChildren ?? []) {
        if (b.type !== 'identifier' && b.type !== 'attribute') continue
        const bid = await declarationOf(fileOf(id), b), found = bid ? await methodOf(bid, name, depth + 1, seen) : undefined
        if (found) return found
      }
      return undefined
    })
  }
  if (await importsPackage(/^graphene(\.|$)/)) for (const file of files) {
    const f = await readFacts(file)
    // A call to graphene.Schema, or to a repository function named *schema* given a root by keyword, that passes parameters on to one (`build_federated_schema(Query, mutation=Mutation)`).
    const schemas = f.tree.rootNode.descendantsOfType('call').filter((c) => dotted(f, c.childForFieldName('function')!) === 'graphene.Schema' || (/schema/i.test(calleeName(c).text) && ['mutation', 'subscription', 'query'].some((k) => keyword(c, k))))
    if (!schemas.length) continue
    await inOpenFile(file, async () => {
      for (const sc of schemas) {
        let argOf = (kind: 'query' | 'mutation' | 'subscription', i: number): Node | undefined => keyword(sc, kind) ?? positional(sc)[i]
        let camelArg = keyword(sc, 'auto_camelcase')
        if (dotted(f, sc.childForFieldName('function')!) !== 'graphene.Schema') {
          const wid = await declarationOf(file, sc.childForFieldName('function')!), wf = wid ? await readFacts(fileOf(wid)) : undefined
          const def = wf?.tree.rootNode.descendantsOfType('function_definition').find((d) => wf.ids.get(d.startIndex) === wid)
          const inner = def?.descendantsOfType('call').find((c) => dotted(wf!, c.childForFieldName('function')!) === 'graphene.Schema')
          if (!def || !wf || !inner) continue
          const params = (def.childForFieldName('parameters')?.namedChildren ?? []).map((q) => (q.type === 'identifier' ? q.text : q.childForFieldName('name')?.text ?? q.namedChildren[0]?.text))
          // The parameter each root is passed through as, and the argument the caller gives it by keyword or position.
          argOf = (kind) => {
            const through = keyword(inner, kind)?.text, at = through === undefined ? -1 : params.indexOf(through)
            return at < 0 ? undefined : keyword(sc, through!) ?? positional(sc)[at]
          }
          camelArg = keyword(inner, 'auto_camelcase')
        }
        const camelOn = camelArg === undefined || camelArg.text === 'True' ? true : camelArg.text === 'False' ? false : undefined
        for (const [i, kind] of (['query', 'mutation', 'subscription'] as const).entries()) {
          const arg = argOf(kind, i)
          const rootId = arg && (arg.type === 'identifier' || arg.type === 'attribute') ? await declarationOf(file, arg) : undefined
          const rf = rootId ? await readFacts(fileOf(rootId)) : undefined, cls = rootId ? rf!.classes.get(rootId) : undefined
          if (!rootId || !cls || !rf) continue
          // The root's own fields, then those of its bases left to right (a field already seen wins), each base read through the imports to its class.
          type Field = { value: Node; file: string; facts: FileFacts; owner: string }
          const fields = new Map<string, Field>(), seen = new Set<string>()
          const collect = async (id: string, depth: number): Promise<void> => {
            const df = await readFacts(fileOf(id)), c = df.classes.get(id)
            if (!c || seen.has(id) || depth > 8) return
            seen.add(id)
            await inOpenFile(fileOf(id), async () => {
              for (const [field, value] of assigned(c)) if (value.type === 'call' && !fields.has(field)) fields.set(field, { value, file: fileOf(id), facts: df, owner: id })
              for (const b of c.childForFieldName('superclasses')?.namedChildren ?? []) {
                if (b.type !== 'identifier' && b.type !== 'attribute') continue
                const bid = await declarationOf(fileOf(id), b)
                if (bid && (await readFacts(fileOf(bid))).classes.has(bid)) { await collect(bid, depth + 1); continue }
                if (/^(graphene|builtins)(\.|$)/.test(dotted(df, b) ?? b.text)) continue
                relate({ type: 'exposes', origin: 'framework_adapter', source: { symbol: rootId }, site: { path: fileOf(id), range: rangeOf(df, b) }, resolution: 'unresolved', reason: 'not_indexed', detail: { rule: 'graphene_field', why: `the base class ${b.text} is not declared in the repository, so its fields are not read` } })
              }
            })
          }
          await collect(rootId, 0)
          for (const [field, { value, file: ff, facts: fx, owner }] of fields) {
            await inOpenFile(ff, async () => {
              const callee = value.childForFieldName('function')!, site = { path: ff, range: rangeOf(fx, value) }
              const opId = callee.type === 'attribute' && callee.childForFieldName('attribute')!.text === 'Field' ? await declarationOf(ff, callee.childForFieldName('object')!) : undefined
              if (!opId && !/^graphene\.\w+$/.test(dotted(fx, callee) ?? '')) return
              const named = keyword(value, 'name'), exact = named === undefined ? undefined : stringLiteral(named), resolver = keyword(value, 'resolver')
              const unknown = named !== undefined && exact === null ? 'the field name is not a string literal' : exact === undefined && camelOn === undefined ? 'auto_camelcase is not a literal, so the field name is not known' : undefined
              if (unknown) { relate({ type: 'exposes', origin: 'framework_adapter', source: { symbol: rootId }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'graphene_field', why: unknown } }); return }
              const name = exact ?? (camelOn ? camel(field) : field), id = `fw#endpoint#graphql ${kind} ${name}`
              const target = resolver ? (resolver.type === 'identifier' || resolver.type === 'attribute' ? await declarationOf(ff, resolver) : undefined)
                : (opId && await methodOf(opId, 'mutate')) || await methodOf(rootId, `resolve_${field}`) || await methodOf(owner, `resolve_${field}`)
              declare({ local_id: id, path: ff, kind: 'endpoint', name: `graphql ${kind} ${name}`, qualified_name: `graphql ${kind} ${name}`, range: site.range, signature: null })
              relate(target ? { type: 'exposes', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: target }, detail: { rule: 'graphene_field' } }
                : { type: 'exposes', origin: 'framework_adapter', source: { symbol: id }, site, resolution: 'unresolved', reason: 'not_indexed', detail: { rule: 'graphene_field', why: resolver ? 'the resolver is not a function the rules read' : `no ${opId ? 'mutate' : `resolve_${field}`} method on the class` } })
            })
          }
        }
      }
    })
  }
  return { symbols, relationships }
}

/** Files analysed by one Pyright before it is replaced. */
// PROOFMESH_PYRIGHT_TEST_SESSION_FILES lowers it for a test.
const SESSION_FILES = Number(process.env.PROOFMESH_PYRIGHT_TEST_SESSION_FILES) || 40

/**
 * How many Pyright servers the files are shared over, a function of the repository alone so that the same commit gives the same rows on any
 * machine: one per SERVER_EVERY Python files, at most MAX_SERVERS, or the number PROOFMESH_PYRIGHT_SERVERS (`pyright_servers` at initialize) names.
 * Only the adapter's memory budget lowers it (a server is about SERVER_MB, and no more than half the budget may be servers). The number is not in
 * the toolchain (#861): a file's facts are the same on whichever server and session it is dealt to (FR9153), so a file crossing a multiple of
 * SERVER_EVERY re-keys nothing. The cores never decide it: they set `concurrency`, how many servers work at once, which changes no assignment.
 */
const SERVER_MB = 1500, SERVER_EVERY = 150, MAX_SERVERS = 8
function serverCount(files: number, asked: unknown): number {
  const budgetMb = Number(/--max-old-space-size=(\d+)/.exec(process.execArgv.join(' '))?.[1]) || os.totalmem() / 2 ** 21
  const chosen = Number.isInteger(Number(asked)) && Number(asked) > 0 ? Number(asked) : Math.min(MAX_SERVERS, Math.ceil(files / SERVER_EVERY))
  return Math.max(1, Math.min(chosen, Math.floor(budgetMb / 2 / SERVER_MB)))
}
/** The server each Python file belongs to: the files largest first (then by path), each to the server with the fewest bytes so far. */
function dealFiles(files: Iterable<string>, servers: number): Map<string, number> {
  const size = (p: string) => { try { return fs.statSync(path.join(workspace, p)).size } catch { return 0 } }
  const sized = [...files].map((p) => [p, size(p)] as const).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const load = Array<number>(servers).fill(0), dealt = new Map<string, number>()
  for (const [p, n] of sized) { const k = load.indexOf(Math.min(...load)); dealt.set(p, k); load[k]! += n + 1 }
  return dealt
}
let serverOf = new Map<string, number>()
let rank = new Map<string, number>()
/** Lets at most `concurrency` servers analyse at once; the others wait their turn, and the assignment of files to servers is the same. */
let concurrency = 1, running = 0
const waiting: Array<() => void> = []
async function turn<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= concurrency) await new Promise<void>((resolve) => waiting.push(resolve))
  running++
  try { return await fn() } finally { running--; waiting.shift()?.() }
}

async function analyse(file: string) {
  const session = here()
  if (!PYRIGHT_OFF && session.dead && !session.gaveUp) {
    // A first death is restarted from, for this file and the rest of the assignment; a second means Pyright is not staying up on this machine, so the rest is unresolved at once.
    const what = session.deadWhy === 'pyright_stalled' ? 'went silent' : 'died', why = session.deadWhy
    if (session.deaths >= 2) { session.gaveUp = true; send({ jsonrpc: '2.0', method: 'log', params: { level: 'warning', message: `a Pyright server ${what} a second time (${why}); ${file} and the rest of its files are analysed without it, their calls unresolved` } }) }
    else { await session.restart(); send({ jsonrpc: '2.0', method: 'log', params: { level: 'warning', message: `a Pyright server ${what} (${why}); restarted before ${file}` } }) }
  } else if (!PYRIGHT_OFF && !session.gaveUp && session.files >= SESSION_FILES) {
    await session.restart()
    send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `Pyright restarted before ${file}` } })
  }
  session.files++
  return waitingOnPyright(file, () => inOpenFile(file, () => analyseWithPyright(file)))
}

/** The core's timeout measures silence: while Pyright works, which on its first file in a large workspace can take minutes, say so. */
async function waitingOnPyright<T>(what: string, fn: () => Promise<T>): Promise<T> {
  const keepalive = setInterval(() => send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `waiting on Pyright for ${what}` } }), 15000)
  try { return await fn() } finally { clearInterval(keepalive) }
}

async function analyseWithPyright(file: string) {
  const f = await readFacts(file)
  const relationships: unknown[] = []
  const within = (n: Node) => f.symbols.filter((s) => s.kind !== 'module' && s.range.start_byte <= f.at[n.startIndex]! && f.at[n.endIndex]! <= s.range.end_byte).sort((a, b) => b.range.start_byte - a.range.start_byte)[0]?.local_id ?? `${file}#module`
  const calls = f.tree.rootNode.descendantsOfType('call')
  // Definitions are asked for a chunk at a time: Pyright answers each chunk in turn, and a progress line between chunks keeps the
  // core's silence timeout at bay on a file with hundreds of calls while the machine is busy.
  const resolved: Resolution[] = []
  for (let i = 0; i < calls.length; i += 50) {
    resolved.push(...await Promise.all(calls.slice(i, i + 50).map((call) => resolveCall(file, f, call))))
    if (i + 50 < calls.length) send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `${file}: ${i + 50} of ${calls.length} calls` } })
  }
  const endpoints = new Map<string, Sym>()
  // With Pyright off nothing is read from a type checker: the rows are the syntax tier's.
  const origin = PYRIGHT_OFF ? 'syntax' : 'semantic_resolver'
  for (const [k, call] of calls.entries()) {
    const r = resolved[k]!
    const site = { path: file, range: rangeOf(f, call) }
    const client = httpEndpoint(f, call), endpoint = client?.endpoint
    if (endpoint) {
      let sym = endpoints.get(endpoint)
      if (!sym) { sym = { local_id: `${file}#endpoint#${endpoint}`, path: file, kind: 'endpoint', name: endpoint.split(' ')[1]!, qualified_name: endpoint, range: rangeOf(f, call), signature: null }; endpoints.set(endpoint, sym) }
      relationships.push({ type: 'dispatches_to', origin: 'framework_adapter', source: { symbol: within(call) }, site, resolution: 'resolved', target: { symbol: sym.local_id }, detail: { direction: 'outbound', rule: 'http_client', ...(client!.absolute ? { absolute_url: 'true' } : {}), ...client!.host } })
    }
    // A call that does not resolve keeps the name it calls and its argument count, which find its likely targets by name.
    const fn = call.childForFieldName('function'), named = fn?.type === 'attribute' ? fn.childForFieldName('attribute') : fn
    const unbound = { ...(named?.type === 'identifier' ? { callee: named.text } : {}), arity: String(call.childForFieldName('arguments')?.namedChildCount ?? 0) }
    // `super().x()` runs the base class's member and no override of it (#810), so the call says it is not virtual, as a C# `base.x()` does.
    const sup = fn?.type === 'attribute' && fn.childForFieldName('object')?.type === 'call' && fn.childForFieldName('object')!.childForFieldName('function')?.text === 'super' ? { non_virtual: 'true' } : {}
    relationships.push(r.resolution === 'candidate'
      ? { type: 'calls', origin, source: { symbol: within(call) }, site, resolution: 'candidate', candidates: r.candidates, detail: { ...unbound, ...sup } }
      : r.resolution === 'unresolved'
        ? { type: 'calls', origin, source: { symbol: within(call) }, site, ...r, detail: { ...r.detail, ...unbound } }
        : { type: 'calls', origin, source: { symbol: within(call) }, site, ...r, ...(r.resolution === 'resolved' && sup.non_virtual ? { detail: { ...(r as { detail?: object }).detail, ...sup } } : {}) })
  }
  // A use of a repository class or function other than a call, its declaration or an import (a type, a value): one `references` per
  // user and target at its first site, with every further site (protocol 1.3). Only the names the file declares or imports are asked about.
  const declaredHere = f.symbols.filter((s) => s.kind === 'class' || s.kind === 'function').map((s) => s.name)
  const importedHere = f.tree.rootNode.descendantsOfType('import_from_statement').flatMap((n) => n.childrenForFieldName('name').map((c) => (c.type === 'aliased_import' ? c.childForFieldName('alias')! : c).text))
  const asked = new Set([...declaredHere, ...importedHere])
  const isField = (n: Node, type: string, field: string) => n.parent?.type === type && !!n.parent.childForFieldName(field)?.equals(n)
  const inImport = (n: Node) => { for (let p = n.parent; p; p = p.parent) if (p.type === 'import_from_statement' || p.type === 'import_statement') return true; return false }
  // A name a module alias qualifies (`click.Command`), and a re-export (`from .core import Command as Command`), are uses too; the callee of a call is a use only when it names a class (an object created).
  // `from shop import pricing` binds a module as often as a class, so its names qualify too (#949); Pyright then says whether `pricing.x` is a repository symbol.
  const moduleNames = new Set([...f.tree.rootNode.descendantsOfType('import_statement').flatMap((n) => n.namedChildren.map((c) => (c.type === 'aliased_import' ? c.childForFieldName('alias')! : c).text.split('.')[0]!)), ...importedHere])
  const moduleAttribute = (n: Node) => isField(n, 'attribute', 'attribute') && n.parent!.childForFieldName('object')?.type === 'identifier' && moduleNames.has(n.parent!.childForFieldName('object')!.text)
  const reexport = (n: Node) => isField(n, 'aliased_import', 'alias') && n.parent!.childForFieldName('name')?.text === n.text && n.parent!.parent?.type === 'import_from_statement'
  const callee = (n: Node) => isField(n, 'call', 'function') || (n.parent?.type === 'attribute' && isField(n.parent, 'call', 'function') && isField(n, 'attribute', 'attribute'))
  const uses = f.tree.rootNode.descendantsOfType('identifier').filter((n) => !isField(n, 'class_definition', 'name') && !isField(n, 'function_definition', 'name') && !isField(n, 'keyword_argument', 'name') && (reexport(n) || (!inImport(n) && (moduleAttribute(n) || (asked.has(n.text) && !isField(n, 'attribute', 'attribute'))))))
  // A name inside a string annotation or a typing.cast type is a use too. Pyright does not resolve names in every such string, so the name
  // is resolved through the import or definition that binds it in this file, and the pseudo-node keeps the string's place as the use site.
  const binder = (name: string) => f.tree.rootNode.descendantsOfType(['import_from_statement', 'class_definition', 'function_definition']).flatMap((d) => d.type === 'import_from_statement' ? d.childrenForFieldName('name').map((c) => (c.type === 'aliased_import' ? c.childForFieldName('alias')! : c)) : [d.childForFieldName('name')!]).find((n) => n.text === name)
  const inString = (n: Node) => { for (let p = n.parent; p; p = p.parent) if (p.type === 'type') return true; const c = n.parent?.parent; return n.parent?.type === 'argument_list' && c?.type === 'call' && calleeName(c).text === 'cast' && n.parent.namedChild(0)?.equals(n) }
  for (const str of f.tree.rootNode.descendantsOfType('string')) {
    if (str.startPosition.row !== str.endPosition.row || str.namedChildren.some((c) => c.type === 'interpolation') || !inString(str)) continue
    for (const m of str.text.matchAll(/(?<![\w.])[A-Za-z_]\w*/g)) {
      const via = asked.has(m[0]) ? binder(m[0]) : undefined, column = str.startPosition.column + m.index!
      if (via) uses.push({ text: m[0], parent: str.parent, via, startIndex: str.startIndex + m.index!, endIndex: str.startIndex + m.index! + m[0].length, startPosition: { row: str.startPosition.row, column }, endPosition: { row: str.startPosition.row, column: column + m[0].length } } as unknown as Node)
    }
  }
  const usedAs: Array<string | undefined> = []
  for (let i = 0; i < uses.length; i += 50) {
    usedAs.push(...await Promise.all(uses.slice(i, i + 50).map(async (n) => {
      const ids = [...new Set(await Promise.all(((await definitionsOf(file, (n as Node & { via?: Node }).via ?? n)) ?? []).filter(inRepository).map(declaredAt)))]
      return ids.length === 1 && ids[0] && (!callee(n) || (await readFacts(fileOf(ids[0]))).classes.has(ids[0])) ? ids[0] : undefined
    })))
  }
  if (PYRIGHT_OFF) {
    // Without Pyright no use is bound here. A use of a class-like name (CamelCase) that the file declares or imports from the repository is
    // kept as an unresolved reference, one per user and name, for the constrained pass to bind through the imports (#634); names of the
    // standard library and of installed packages are never reported, so no row is left that nothing could bind.
    const boundBy = (n: Node) => n.type === 'import_statement' ? n.namedChildren.filter((c) => c.type === 'dotted_name' || c.type === 'aliased_import').map((c) => (c.type === 'aliased_import' ? c.childForFieldName('alias')!.text : c.text.split('.')[0]!)) : n.childrenForFieldName('name').map((c) => (c.type === 'aliased_import' ? c.childForFieldName('alias')! : c).text)
    const reach = new Set([...f.symbols.filter((s) => s.kind === 'class').map((s) => s.name), ...importRefs(file, f).filter((r) => targets(r).length).flatMap((r) => boundBy(r.node))])
    const named = new Map<string, { site: Range; more: Range[]; how: Set<string>; name: string; owner: string }>()
    for (const n of uses) {
      const full = moduleAttribute(n) ? `${n.parent!.childForFieldName('object')!.text}.${n.text}` : n.text
      if (!/^_?[A-Z]\w*[a-z]/.test(n.text) || !reach.has(full.split('.')[0]!)) continue
      let how = reexport(n) ? 'reexport' : callee(n) ? 'create' : 'value'
      for (let p = n.parent; p; p = p.parent) if (p.type === 'type') { how = 'type'; break }
      const owner = within(n), site = rangeOf(f, n), u = named.get(`${owner}\n${full}`)
      if (u) { u.more.push(site); u.how.add(how) } else named.set(`${owner}\n${full}`, { site, more: [], how: new Set([how]), name: full, owner })
    }
    for (const u of named.values()) relationships.push({ type: 'references', origin: 'syntax', source: { symbol: u.owner }, site: { path: file, range: u.site }, ...(u.more.length ? { sites: u.more } : {}), resolution: 'unresolved', reason: 'outside_capability', detail: { name: u.name, use: [...u.how].sort().join(','), why: 'pyright_off' } })
  }
  const used = new Map<string, { site: Range; more: Range[]; how: Set<string>; returned?: Range; depends?: Range }>()
  for (const [k, n] of uses.entries()) {
    const target = usedAs[k], owner = within(n)
    if (!target || target === owner) continue
    let how = reexport(n) ? 'reexport' : callee(n) ? 'create' : 'value'
    for (let p = n.parent; p; p = p.parent) if (p.type === 'type') { how = 'type'; break }
    const u = used.get(`${owner}\n${target}`)
    const dep = n.parent?.type === 'argument_list' && n.parent.parent?.type === 'call' ? n.parent.parent.childForFieldName('function') : null
    const depends = dep && /^(?:\w+\.)?(?:Depends|Security)$/.test(dep.text) && n.parent!.namedChild(0)?.equals(n) ? rangeOf(f, n) : undefined
    const returned = n.parent?.type === 'return_statement' ? rangeOf(f, n) : undefined
    if (u) { u.more.push(rangeOf(f, n)); u.how.add(how); u.returned ??= returned; u.depends ??= depends } else used.set(`${owner}\n${target}`, { site: rangeOf(f, n), more: [], how: new Set([how]), returned, depends })
  }
  for (const [key, u] of used) {
    const [owner, target] = key.split('\n')
    relationships.push({ type: 'references', origin: 'semantic_resolver', source: { symbol: owner }, site: { path: file, range: u.site }, ...(u.more.length ? { sites: u.more } : {}), resolution: 'resolved', target: { symbol: target }, detail: { use: [...u.how].sort().join(',') } })
    // FastAPI runs a `Depends(fn)` dependency when it serves the route, so the route reaches it.
    if (u.depends) relationships.push({ type: 'calls', origin: 'semantic_resolver', source: { symbol: owner }, site: { path: file, range: u.depends }, resolution: 'resolved', target: { symbol: target }, detail: { rule: 'fastapi_depends' } })
    // A function a function defines and hands on (a decorator factory returns it, a call takes it as a callback) is run by whoever receives it, so its definer reaches it.
    const own = f.symbols.find((x) => x.local_id === owner), inner = f.symbols.find((x) => x.local_id === target)
    const handed = u.returned ?? (u.how.size === 1 && u.how.has('type') ? undefined : u.site)
    if (handed && own && inner?.kind === 'function' && own.range.start_byte < inner.range.start_byte && inner.range.end_byte <= own.range.end_byte) relationships.push({ type: 'calls', origin: 'semantic_resolver', source: { symbol: owner }, site: { path: file, range: handed }, resolution: 'resolved', target: { symbol: target }, detail: { callee: inner.name, ...(u.returned ? { returned: 'true' } : { passed: 'true' }) } })
  }
  const refs = importRefs(file, f)
  for (const r of refs) for (const to of targets(r)) relationships.push({ type: 'imports', origin: 'semantic_resolver', source: { file }, site: { path: file, range: rangeOf(f, r.node) }, resolution: 'resolved', target: { file: to } })
  // A name imported from a module that re-exports it (`from click import Option`) depends on the file that declares it.
  const through = new Set<string>()
  for (const r of refs) {
    const direct = r.node.type === 'import_from_statement' ? targets(r) : []
    for (const c of direct.length ? r.node.childrenForFieldName('name') : []) {
      for (const t of direct) {
        const to = await declaringFile(t, (c.type === 'aliased_import' ? c.childForFieldName('name')! : c).text)
        if (!to || to === file || direct.includes(to) || through.has(`${r.node.startIndex}\n${to}`)) continue
        through.add(`${r.node.startIndex}\n${to}`)
        relationships.push({ type: 'imports', origin: 'semantic_resolver', source: { file }, site: { path: file, range: rangeOf(f, r.node) }, resolution: 'resolved', target: { file: to } })
      }
    }
  }
  await inheritedTestRoles(file, f)
  for (const id of f.classes.keys()) {
    // A base outside the repository is named, unresolved, as the syntax tier names one; the gRPC server rule reads it (FR403).
    for (const b of await basesOf(id)) relationships.push({ type: 'inherits', origin: b.symbol ? 'semantic_resolver' : origin, source: { symbol: id }, site: { path: file, range: rangeOf(f, b.node) }, ...(b.symbol ? { resolution: 'resolved', target: { symbol: b.symbol } } : { resolution: 'unresolved', reason: 'outside_capability', detail: { name: b.external!, ...(PYRIGHT_OFF ? { why: 'pyright_off' } : {}) } }) })
  }
  for (const id of f.classes.keys()) {
    for (const [name, m] of await methodsOf(id)) {
      for (const target of new Set(await overriddenIn(id, name))) relationships.push({ type: 'overrides', origin: 'semantic_resolver', source: { symbol: m.id }, site: { path: file, range: rangeOf(f, m.name) }, resolution: 'resolved', target: { symbol: target } })
    }
  }
  // A class that defines every method of a Protocol, with an argument count that accepts its calls, structurally implements it: an inferred implements edge
  // and an overrides edge per method, so a call through the Protocol reaches the class (#1008). `__init__` is not part of what a Protocol asks of its implementers.
  for (const [id, cls] of f.classes) {
    if (isProtocol(f, cls)) continue
    const own = await allMethods(id)
    for (const p of await protocols()) {
      if (p.id === id || (await basesOf(id)).some((b) => b.symbol === p.id)) continue
      const need = [...p.methods].filter(([n]) => n !== '__init__')
      if (!need.length || !need.every(([n, pm]) => { const m = own.get(n); if (!m) return false; const a = arity(m.name.parent!), b = arity(pm.name.parent!); return a.min <= b.min && a.max >= b.max })) continue
      const site = { path: file, range: rangeOf(f, cls.childForFieldName('name')!) }, inferred = 'the class defines every method of the Protocol with an argument count that accepts its calls; Python does not declare structural conformance'
      relationships.push({ type: 'implements', origin: 'semantic_resolver', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: p.id }, detail: { inferred } })
      // A method inherited from another file is sited at the class: its name's offsets are that file's, which no outline keeps.
      for (const [n, pm] of need) relationships.push({ type: 'overrides', origin: 'semantic_resolver', source: { symbol: own.get(n)!.id }, site: fileOf(own.get(n)!.id) === file ? { path: file, range: rangeOf(f, own.get(n)!.name) } : site, resolution: 'resolved', target: { symbol: pm.id }, detail: { inferred } })
    }
  }
  const resources = await resourcesIn(file)
  for (const call of calls) {
    const resource = resources.get(call.startIndex)
    if (!resource) continue
    relationships.push(...await resourceFacts(file, f, call, resource.local_id))
  }
  const syntax = f.tree.rootNode.hasError ? 'partial' : 'complete'
  const unresolved = resolved.some((r) => r.resolution === 'unresolved' || r.resolution === 'candidate')
  const lost = resolved.filter((r) => r.resolution === 'unresolved' && /^pyright_(died|stalled|restarted)$/.test(r.detail?.why ?? '')).length
  if (lost) send({ jsonrpc: '2.0', method: 'log', params: { level: 'warning', message: `${file}: Pyright was lost (died or replaced); ${lost} calls are unresolved` } })
  const stuck = resolved.filter((r) => r.resolution === 'unresolved' && r.detail?.why === 'pyright_timeout').length
  if (stuck) send({ jsonrpc: '2.0', method: 'log', params: { level: 'warning', message: `${file}: Pyright answered nothing within ${REQUEST_MS / 1000} s for ${stuck} calls; they are unresolved` } })
  // Only imports of repository files are reported, so imports are partial wherever a file imports anything else.
  const external = refs.some((r) => !targets(r).length)
  // Only references between Pulumi resources and uses of classes and functions are reported, and every file is read for them, so references are partial even where it has none.
  return { symbols: [...f.symbols, ...endpoints.values(), ...resources.values()], relationships, result: { path: file, status: 'ok', capabilities: { text: 'complete', syntax, symbols: 'complete', imports: external ? 'partial' : 'complete', references: 'partial', resolved_calls: unresolved ? 'partial' : 'complete', framework: endpoints.size || resources.size ? 'partial' : 'unsupported' } } }
}

/** The repository's installed packages, read from a virtual environment's site-packages, never by running its interpreter (A2). */
function findSitePackages(root: string | undefined): string | null {
  if (!root) return null
  for (const venv of ['.venv', 'venv']) {
    const lib = path.join(root, venv, 'lib')
    if (!fs.existsSync(lib)) continue
    for (const py of fs.readdirSync(lib).filter((d) => d.startsWith('python')).sort()) {
      const sp = path.join(lib, py, 'site-packages')
      if (fs.existsSync(sp)) return sp
    }
  }
  return null
}

/** site-packages as Pyright is shown it: links to every entry but the .pth files. Pyright searches a .pth file's directories ahead of any
 *  extra path, and an editable install of the repository's own package names a directory of the original checkout, outside the
 *  workspace. Each such directory is searched in the workspace instead, ahead of the installed packages. */
function searchPaths(sp: string, repositoryRoot: string): string[] {
  shadow = fs.mkdtempSync(path.join(os.tmpdir(), 'proofmesh-site-'))
  process.on('exit', () => fs.rmSync(shadow!, { recursive: true, force: true }))
  const root = fs.realpathSync(repositoryRoot), editable: string[] = []
  for (const e of fs.readdirSync(sp).sort()) {
    if (!e.endsWith('.pth')) { fs.symlinkSync(path.join(sp, e), path.join(shadow, e)); continue }
    for (const line of fs.readFileSync(path.join(sp, e), 'utf8').split('\n').map((l) => l.trim())) {
      // shortcut: a .pth directory outside the repository is dropped, so what it holds resolves as outside_capability; add it as a search path if that matters.
      if (!path.isAbsolute(line) || !fs.existsSync(line)) continue
      const rel = path.relative(root, fs.realpathSync(line))
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) editable.push(path.join(workspace, rel))
    }
  }
  return [...editable, shadow]
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const req = JSON.parse(line)
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: req.id, result })
  try {
    if (req.method === 'initialize') {
      await Parser.init()
      workspace = req.params.workspace
      unannotated = req.params.config?.pyright_unannotated === 'off' ? 'off' : 'on'
      PYRIGHT_OFF = req.params.config?.pyright === 'off'
      pythonFiles = new Set((req.params.files as Array<{ path: string; language: string }>).filter((x) => x.language === 'python').map((x) => x.path))
      sitePackages = findSitePackages(req.params.repository_root)
      const distributions = sitePackages ? fs.readdirSync(sitePackages).filter((d) => d.endsWith('.dist-info')).map((d) => d.replace(/\.dist-info$/, '')).sort() : []
      installed = new Set(sitePackages ? fs.readdirSync(sitePackages).filter((d) => !d.includes('.') || d.endsWith('.py')).map((d) => d.replace(/\.py$/, '')) : [])
      // The src layout: `import pkg` names src/pkg, as Pyright's own autoSearchPaths would find it (which any extra path switches off).
      sourceRoots = [...pythonFiles].some((p) => p.startsWith('src/')) ? ['src'] : []
      extraPaths = [...sourceRoots.map((r) => path.join(workspace, r)), ...(sitePackages ? searchPaths(sitePackages, req.params.repository_root) : [])]
      sessions.length = 0
      const servers = PYRIGHT_OFF ? 1 : serverCount(pythonFiles.size, req.params.config?.pyright_servers)
      const cores = Number(req.params.config?.pyright_concurrency)
      concurrency = Number.isInteger(cores) && cores > 0 ? cores : Math.max(1, os.availableParallelism() - 1)
      serverOf = dealFiles(pythonFiles, servers)
      rank = new Map([...pythonFiles].sort().map((p, i) => [p, i]))
      for (let i = 0; i < servers; i++) sessions.push(new Session())
      await Promise.all(sessions.map((x) => x.start()))
      reply({
        adapter: { id: 'python', version: VERSION, protocol_version: '1.3', languages: ['python'], toolchain: { ...toolchain(['python']), pyright: PYRIGHT_OFF ? 'off' : pyrightVersion, pyright_unannotated: unannotated } },
        capabilities: { symbols: true, imports: true, resolved_calls: !PYRIGHT_OFF }, external_inputs: distributions.map((d) => `pypi:${d.replace(/-(?=[^-]*$)/, '/')}`), units: await units(),
      })
    } else if (req.method === 'workspace') {
      // A mistake in the table or entry-point rules costs their facts, not the index.
      const out = { symbols: [] as unknown[], relationships: [] as unknown[], file_results: [], diagnostics: [] as unknown[] }
      for (const [what, rules] of [['table mappings', tables], ['migrations', migrations], ['entry points', entryPoints]] as const) {
        const t = await waitingOnPyright(`the ${what}`, rules).catch((e: Error) => e)
        if (t instanceof Error) out.diagnostics.push({ level: 'error', message: `could not read ${what}: ${t.message}` })
        else { out.symbols.push(...t.symbols); out.relationships.push(...t.relationships) }
      }
      reply(out)
    } else if (req.method === 'analyze') {
      const out = { symbols: [] as unknown[], relationships: [] as unknown[], file_results: [] as unknown[], diagnostics: [] as unknown[] }
      // Each file belongs to one server, by the deal made at initialize from the file list alone; a server takes its files in the order of that list.
      // So which files a server saw before another, and when it restarts, never depends on timing or on how many servers could run at once.
      // The rows are put together in the order the files were asked for.
      const paths = req.params.paths as string[], answers: Array<Awaited<ReturnType<typeof analyse>> | Error> = []
      const queues = sessions.map(() => [] as number[])
      for (const i of paths.map((_, i) => i).sort((a, b) => (rank.get(paths[a]!) ?? 0) - (rank.get(paths[b]!) ?? 0) || a - b)) queues[(serverOf.get(paths[i]!) ?? 0) % sessions.length]!.push(i)
      await Promise.all(sessions.map((session, k) => ambient.run(session, async () => {
        for (const i of queues[k]!) {
          try {
            answers[i] = await turn(() => analyse(paths[i]!))
            // Progress: the core's timeout measures silence, and Pyright may take seconds over a large file.
            send({ jsonrpc: '2.0', method: 'log', params: { level: 'debug', message: `analysed ${paths[i]}` } })
          } catch (e) { answers[i] = e as Error }
        }
      })))
      for (const [i, r] of answers.entries()) {
        if (r instanceof Error) {
          out.file_results.push({ path: paths[i], status: 'failed', capabilities: { text: 'complete', syntax: 'failed' } })
          out.diagnostics.push({ level: 'error', message: `could not analyse ${paths[i]}: ${r.message}` })
        } else { out.symbols.push(...r.symbols); out.relationships.push(...r.relationships); out.file_results.push(r.result) }
      }
      reply(out)
    } else if (req.method === 'shutdown') {
      reply({})
      for (const x of sessions) x.child?.kill()
      process.exit(0)
    }
  } catch (e) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: (e as Error).message } })
  }
})
