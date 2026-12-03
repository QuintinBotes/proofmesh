// Deploy files (FR2240 to FR2247): Dockerfiles, Compose files, Kubernetes manifests and CI workflows, read as captured text and never run: no
// docker, kubectl, helm or workflow, and nothing fetched. A Dockerfile stage is an `image`; a Compose service and a Kubernetes Service or Ingress
// a `service`; a Deployment, StatefulSet, DaemonSet, Job or CronJob a `workload`; a CI job a `job`. Every row is inferred, names its rule in
// detail.rule and sits at the line of its instruction. YAML is read with the OpenAPI reader (FR2247); environment values are never recorded.
import path from 'node:path'
import { NestingLimit, parseYaml, MAX_DEPTH, type DocNode } from './openapi.js'

type Fact = Record<string, unknown>
type Range = { start_byte: number; end_byte: number; start_line: number; end_line: number }
export type DeployContext = {
  files: Set<string>
  read: (p: string) => string | undefined
  /** The scripts a package.json the build adapter read declares. */
  scripts: (manifest: string) => Set<string> | undefined
  /** The source a build output path is compiled from, where a tsconfig records outDir (FR2244). */
  fromOutput: (p: string) => string | undefined
  /** `detail` is a machine-readable reason kept on the file's own row (`templated:helm`, FR9830). */
  partial: (file: string, reason: string, detail?: string) => void
  fail: (file: string, e: unknown) => void
}
type Doc = { path: string; text: string; range: (start: number, end: number) => Range }
type Run = { target?: string; reason?: string; detail: Record<string, string> }

// The same names languages.ts routes here; whatever else is routed is Kubernetes YAML, picked by its content.
const DOCKERFILE = /(^|\/)(Dockerfile(\.[^/]+)?|[^/]+\.dockerfile)$/
const COMPOSE = /(^|\/)(compose|docker-compose[^/]*)\.ya?ml$/
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/
const GITLAB = /(^|\/)\.gitlab-ci\.yml$/
// Go-template actions Helm charts use; any other `{{` is templated without saying which engine.
const HELM = /\{\{-?\s*(\.(Values|Release|Chart|Capabilities|Files|Template)\b|(include|template|tpl|toYaml|default|required|define|if|else|end|range|with)\b)/
// Backstage catalog entities (FR9802): the kinds read, and the symbol kind each is recorded as.
const BACKSTAGE_KINDS: Record<string, string> = { Component: 'service', API: 'service', System: 'service', Resource: 'resource', Group: 'team' }
const K8S_WORKLOADS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob'])

const dirOf = (p: string) => (path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p))
/** A path written in `dir`, from the repository root; one that leaves the repository starts with `..`. */
const join = (dir: string, p: string) => path.posix.normalize(path.posix.join(dir || '.', p)).replace(/^\.\/?$/, '').replace(/\/$/, '')
const why = (rule: string) => ({ rule, inferred: 'deploy_pattern' })
const member = (n: DocNode | undefined, key: string) => (n?.kind === 'object' ? n.members!.find((m) => m.key === key) : undefined)
const at = (n: DocNode | undefined, ...keys: string[]) => keys.reduce<DocNode | undefined>((x, k) => member(x, k)?.value, n)
const items = (n: DocNode | undefined) => (n?.kind === 'array' ? n.items! : [])
// A template action left in a document that only parses once it is replaced by this mark (FR9920) is no literal.
const ACTION = '\uE000'
/** A value read literally: a string with no template in it; anything else is not read, never guessed (FR2240 scenario 6). */
const lit = (n: DocNode | undefined) => (n?.kind === 'string' && !n.value!.includes('{{') && !n.value!.includes(ACTION) ? n.value! : undefined)
const keys = (n: DocNode | undefined) => (n?.kind === 'object' ? n.members!.map((m) => m.key) : items(n).flatMap((i) => (lit(i) ? [lit(i)!.split('=')[0]!] : [])))
/** An image reference without its tag or digest, as two files that name one image both write it. */
const repoOf = (image: string) => image.replace(/@.*$/, '').replace(/:[^/:]*$/, '')

function docOf(file: string, text: string): Doc {
  // Each line's start as a code unit index and as a UTF-8 byte offset, so an offset converts within its own line.
  const lines = [0], lineBytes = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') { lineBytes.push(lineBytes.at(-1)! + Buffer.byteLength(text.slice(lines.at(-1), i + 1))); lines.push(i + 1) }
  const lineOf = (o: number) => { let lo = 0, hi = lines.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lines[mid]! <= o) lo = mid; else hi = mid - 1 } return lo + 1 }
  const byte = (o: number) => { const l = lineOf(o) - 1; return lineBytes[l]! + Buffer.byteLength(text.slice(lines[l], o)) }
  return { path: file, text, range: (s, e) => ({ start_byte: byte(s), end_byte: Math.max(byte(e), byte(s) + 1), start_line: lineOf(s), end_line: lineOf(Math.max(e - 1, s)) }) }
}

/** A shell line as its commands, each a list of words: split on `&&`, `||`, `;` and `|`, quotes removed. shortcut: no expansion, subshells or heredocs; a word holding `$` is kept as written and names nothing. */
export function shellCommands(line: string): string[][] {
  const out: string[][] = [[]]
  let word = '', quote = '', open = false
  const end = () => { if (open) out.at(-1)!.push(word); word = ''; open = false }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quote) { if (c === quote) quote = ''; else if (c === '\\' && quote === '"') word += line[++i] ?? ''; else word += c; continue }
    if (c === '"' || c === "'") { quote = c; open = true } else if (c === '#' && !open) break
    else if (/\s/.test(c)) end()
    else if (c === ';' || c === '|' || c === '&') { end(); if (out.at(-1)!.length) out.push([]); if (line[i + 1] === c) i++ } else if (c === '\\') { word += line[++i] ?? ''; open = true } else { word += c; open = true }
  }
  end()
  return out.filter((w) => w.length)
}

/** The targets a Makefile declares, `name:` at the start of a line; special targets (`.PHONY`) and variable assignments are not targets. */
const makeTargets = (text: string) => new Set([...text.matchAll(/^([A-Za-z0-9_][\w./-]*)\s*:(?!=)/gm)].map((m) => m[1]!))

/**
 * What a command runs (FR2244), in order: a literal path that exists, a package script, a build output mapped back to its source, a Python `-m`
 * module. `locate` turns a path as the command writes it into a repository path, or undefined when it names none. A command naming no repository
 * code (a tool on PATH, a package manager's own command) is undefined; one that names code this cannot find is unresolved with its text.
 */
export function resolveRun(words: string[], locate: (p: string) => string | undefined, ctx: Pick<DeployContext, 'files' | 'read' | 'scripts' | 'fromOutput'>): Run | undefined {
  let w = words
  while (w.length && (/^\w+=/.test(w[0]!) || w[0] === 'exec')) w = w.slice(1)
  if (!w.length) return undefined
  const command = w.join(' '), head = path.posix.basename(w[0]!)
  const missing = (detail: Record<string, string>): Run => ({ reason: /[$`]/.test(command) ? 'dynamic_specifier' : 'dependency_missing', detail: { command, ...detail } })
  if (/^(ba)?sh$/.test(head) && w[1] === '-c' && w[2]) { const inner = shellCommands(w[2])[0]; return inner && resolveRun(inner, locate, ctx) }
  if (['npm', 'pnpm', 'yarn'].includes(head) || (head === 'bun' && w[1] === 'run')) {
    // shortcut: a flag's value (`--filter api`) is read as an argument, so such a command names no script.
    const args = w.slice(1).filter((a) => !a.startsWith('-'))
    const explicit = args[0] === 'run' || args[0] === 'run-script'
    const script = explicit ? args[1] : head !== 'npm' || ['start', 'test', 'stop', 'restart'].includes(args[0] ?? '') ? args[0] : undefined
    if (!script) return undefined
    const manifest = locate('package.json')
    if (manifest && ctx.scripts(manifest)?.has(script)) return { target: manifest, detail: { command, script } }
    // `pnpm install` names no script: it is the package manager's own command.
    return explicit || head === 'npm' ? missing({ script }) : undefined
  }
  if (head === 'make') {
    const target = w.slice(1).find((a) => !a.startsWith('-') && !a.includes('='))
    if (!target) return undefined
    const file = locate('Makefile'), text = file && ctx.files.has(file) ? ctx.read(file) : undefined
    return text !== undefined && makeTargets(text).has(target) ? { target: file!, detail: { command, make_target: target } } : missing({ make_target: target })
  }
  let written: string | undefined
  if (/^(node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|ruby|php|perl|bash|sh)$/.test(head)) {
    const m = w.indexOf('-m')
    if (/^python/.test(head) && m > 0 && w[m + 1]) {
      const mod = w[m + 1]!, file = [`${mod.replace(/\./g, '/')}.py`, `${mod.replace(/\./g, '/')}/__main__.py`].map(locate).find((f) => f !== undefined && ctx.files.has(f))
      return file ? { target: file, detail: { command, module: mod } } : missing({ module: mod })
    }
    written = w.slice(1).find((a) => !a.startsWith('-'))
  } else if (w[0]!.includes('/')) written = w[0]
  if (!written) return undefined
  const file = locate(written)
  if (file !== undefined && ctx.files.has(file)) return { target: file, detail: { command } }
  const source = file === undefined ? undefined : ctx.fromOutput(file)
  if (source) return { target: source, detail: { command, output: file! } }
  // An absolute path the build does not put there is the image's own (`/bin/sh`), not code of the repository.
  return file === undefined && written.startsWith('/') ? undefined : missing({ path: written })
}

type Instruction = { op: string; args: string; start: number; end: number }
/** A Dockerfile's instructions, continuation lines joined. shortcut: heredocs (`RUN <<EOF`) are not read, so their lines read as instructions. */
function instructions(text: string): Instruction[] {
  const out: Instruction[] = []
  let cur: Instruction | undefined, offset = 0
  for (const raw of text.split('\n')) {
    const lineStart = offset
    offset += raw.length + 1
    const line = raw.replace(/\r$/, '')
    if (/^\s*#/.test(line) || (!cur && !line.trim())) continue
    const more = /\\\s*$/.test(line), body = line.replace(/\\\s*$/, '')
    if (cur) { cur.args += ` ${body.trim()}`; cur.end = lineStart + line.length } else {
      const m = /^(\s*)(\S+)\s*(.*)$/.exec(body)
      if (!m) continue
      cur = { op: m[2]!.toUpperCase(), args: m[3]!, start: lineStart + m[1]!.length, end: lineStart + line.length }
    }
    if (!more) { out.push(cur); cur = undefined }
  }
  if (cur) out.push(cur)
  return out
}
/** An exec-form argument list (`["node", "x.js"]`), or undefined for the shell form. */
const execForm = (args: string): string[] | undefined => { try { const v = JSON.parse(args.trim()); return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined } catch { return undefined } }

type Copy = { from?: string; srcs: string[]; dest: string; at: Instruction }
type Stage = { id: string; index: number; alias?: string; base: string; parent?: Stage; workdir: string; copies: Copy[]; from: Instruction; end: number; cmd?: Instruction; entrypoint?: Instruction }
type Image = { stages: Stage[]; final: Stage; locate: (contextDir: string) => (p: string) => string | undefined }

function dockerfile(doc: Doc, ctx: DeployContext, out: { symbols: Fact[]; relationships: Fact[] }): Image | undefined {
  const stages: Stage[] = []
  const named = (ref: string) => stages.find((s) => s.alias?.toLowerCase() === ref.toLowerCase()) ?? (/^\d+$/.test(ref) ? stages[Number(ref)] : undefined)
  for (const ins of instructions(doc.text)) {
    const words = execForm(ins.args) ?? ins.args.split(/\s+/).filter(Boolean)
    if (ins.op === 'FROM') {
      const [base = '', as, alias] = words.filter((x) => !x.startsWith('--'))
      const parent = named(base)
      stages.push({ id: `${doc.path}#image#${stages.length}`, index: stages.length, ...(/^as$/i.test(as ?? '') && alias ? { alias } : {}), base, ...(parent ? { parent } : {}), workdir: parent?.workdir ?? '/', copies: [], from: ins, end: ins.end })
      continue
    }
    const st = stages.at(-1)
    if (!st) continue
    st.end = ins.end
    if (ins.op === 'WORKDIR') st.workdir = path.posix.resolve(st.workdir, (words[0] ?? '').replace(/^["']|["']$/g, ''))
    else if (ins.op === 'CMD') st.cmd = ins
    else if (ins.op === 'ENTRYPOINT') st.entrypoint = ins
    else if (ins.op === 'COPY' || ins.op === 'ADD') {
      const from = words.find((x) => x.startsWith('--from='))?.slice('--from='.length), rest = words.filter((x) => !x.startsWith('--'))
      if (rest.length < 2) continue
      const dest = rest.at(-1)!
      st.copies.push({ ...(from ? { from } : {}), srcs: rest.slice(0, -1), dest: dest.startsWith('/') ? dest : path.posix.join(st.workdir, dest), at: ins })
    }
  }
  if (!stages.length) return undefined
  /** The context path a container path holds, through the COPY lines that put it there, across `COPY --from` and `FROM <stage>`. */
  const toContext = (st: Stage, abs: string, hops = 0): string | undefined => {
    if (hops > 32) return undefined
    for (const c of [...st.copies].reverse()) {
      const dest = c.dest.replace(/\/+$/, '') || '/', many = c.dest.endsWith('/') || c.srcs.length > 1
      for (const s of c.srcs) {
        // shortcut: a source is a directory unless its name has an extension, and a directory's contents land in dest.
        const isDir = s.endsWith('/') || s === '.' || s === '..' || !/\.[^/.]+$/.test(path.posix.basename(s))
        const inner = abs.startsWith(dest === '/' ? '/' : `${dest}/`) ? abs.slice(dest === '/' ? 1 : dest.length + 1) : undefined
        const src = isDir ? (abs === dest ? s : inner ? path.posix.join(s, inner) : undefined) : abs === (many ? path.posix.join(dest, path.posix.basename(s)) : dest) ? s : undefined
        if (src === undefined) continue
        if (!c.from) return path.posix.normalize(src).replace(/^\.\/?/, '')
        const from = named(c.from)
        return from ? toContext(from, src.startsWith('/') ? src : path.posix.join(from.workdir, src), hops + 1) : undefined
      }
    }
    return st.parent ? toContext(st.parent, abs, hops + 1) : undefined
  }
  const final = stages.at(-1)!
  const locate = (contextDir: string) => (p: string) => { const c = toContext(final, p.startsWith('/') ? p : path.posix.join(final.workdir, p)); return c === undefined ? undefined : join(contextDir, c) }
  const dir = dirOf(doc.path)
  const rel = (type: string, st: Stage, ins: Instruction, target: Fact, rule: string, detail: Record<string, string> = {}) => out.relationships.push({ type, origin: 'configuration_adapter', source: { symbol: st.id }, site: { path: doc.path, range: doc.range(ins.start, ins.end) }, ...target, detail: { ...detail, ...why(rule) } })
  const stageOrImage = (ref: string): Fact => { const s = named(ref); return s ? { resolution: 'resolved', target: { symbol: s.id } } : /\$/.test(ref) ? { resolution: 'unresolved', reason: 'dynamic_specifier' } : { resolution: 'resolved_external', target: { external: { module: 'docker', name: ref } } } }
  for (const st of stages) {
    const name = st.alias ?? String(st.index)
    out.symbols.push({ local_id: st.id, path: doc.path, kind: 'image', name, qualified_name: `${doc.path}:${name}`, range: doc.range(st.from.start, st.end), signature: `FROM ${st.from.args}`.replace(/\s+/g, ' ') })
    if (st.base !== 'scratch') rel('builds_from', st, st.from, st.parent ? { resolution: 'resolved', target: { symbol: st.parent.id } } : stageOrImage(st.base), 'docker_from', { image: st.base })
    for (const c of st.copies) {
      if (c.from) { rel('builds_from', st, c.at, stageOrImage(c.from), 'docker_copy_from', { stage: c.from }); continue }
      // A file a COPY names is used by the image (FR2240 scenario 5); a directory or `.` names no one file.
      for (const s of c.srcs) { const f = join(dir, s); if (ctx.files.has(f)) rel('references', st, c.at, { resolution: 'resolved', target: { file: f } }, 'docker_copy', { path: s }) }
    }
  }
  // What the final stage starts, its own ENTRYPOINT and CMD or those of the stage it is built from (FR2240).
  let entrypoint: Instruction | undefined, cmd: Instruction | undefined
  for (let s: Stage | undefined = final; s; s = s.parent) { entrypoint ??= s.entrypoint; cmd ??= s.cmd }
  for (const [ins, rule] of [[entrypoint, 'docker_entrypoint'], [cmd, 'docker_cmd']] as const) {
    if (!ins) continue
    const exec = execForm(ins.args)
    for (const words of exec ? [exec] : shellCommands(ins.args)) runRows(final.id, doc, ins.start, ins.end, words, locate(dir), ctx, rule, out)
  }
  return { stages, final, locate }
}

/** The runs row of one command, and, where it runs a script whose line is a literal `exec`, the command that line starts (one level). */
function runRows(source: string, doc: Doc, start: number, end: number, words: string[], locate: (p: string) => string | undefined, ctx: DeployContext, rule: string, out: { relationships: Fact[] }) {
  const push = (run: Run, extra: Record<string, string>) => out.relationships.push({ type: 'runs', origin: 'configuration_adapter', source: { symbol: source }, site: { path: doc.path, range: doc.range(start, end) }, ...(run.target ? { resolution: 'resolved', target: { file: run.target } } : { resolution: 'unresolved', reason: run.reason }), detail: { ...run.detail, ...extra, ...why(rule) } })
  const run = resolveRun(words, locate, ctx)
  if (!run) return
  push(run, {})
  const script = run.target && !run.detail.script && !run.detail.make_target && /\.(sh|bash)$/.test(run.target) ? ctx.read(run.target) : undefined
  for (const m of script?.matchAll(/^\s*exec\s+([^$`\n]+)$/gm) ?? []) {
    const next = shellCommands(m[1]!)[0], followed = next && resolveRun(next, locate, ctx)
    if (followed) push(followed, { via: run.target! })
  }
}

/** Each document of a YAML stream, the others blanked so offsets stay the file's; template lines (`{{- if }}`) are blanked too. */
function yamlDocuments(text: string): string[] {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ')
  const plain = text.replace(/^[ \t]*\{\{.*\}\}[ \t]*$/gm, blank)
  const cuts = [0, ...[...plain.matchAll(/^---[^\S\n]*(#.*)?$/gm)].map((m) => m.index!), plain.length]
  return cuts.slice(0, -1).map((c, i) => blank(plain.slice(0, c)) + plain.slice(c, cuts[i + 1]) + blank(plain.slice(cuts[i + 1])))
}

/**
 * What each position of a Helm template sits under: the control actions (`{{- if .Values.x }}`, `with`, `range`, `define`, `block`) open there (FR10000).
 * Only actions alone on their line are read, the lines `yamlDocuments` blanks; an `else` replaces its block's text with itself and the block it follows.
 */
function helmBlocks(text: string): Array<{ at: number; open: string[] }> {
  const out: Array<{ at: number; open: string[] }> = [], stack: string[] = []
  for (const line of text.matchAll(/^[ \t]*(\{\{.*\}\})[ \t]*$/gm)) {
    for (const a of line[1]!.matchAll(/\{\{-?\s*(.*?)\s*-?\}\}/g)) {
      const action = a[1]!.replace(/\s+/g, ' ')
      if (/^(if|with|range|define|block)\b/.test(action)) stack.push(action)
      else if (/^else\b/.test(action) && stack.length) stack.push(`${action}, after ${stack.pop()}`)
      else if (/^end\b/.test(action)) stack.pop()
      else continue
      out.push({ at: line.index! + line[0].length, open: [...stack] })
    }
  }
  return out
}

/** The lines of a `run:` or `script:` value with where each sits: a plain or quoted scalar is one line, a block scalar (`|`) each line under it. */
function scriptLines(doc: Doc, n: DocNode): Array<{ text: string; start: number; end: number }> {
  if (n.kind === 'string') return [{ text: n.value!, start: n.start, end: n.end }]
  const raw = doc.text.slice(n.start, n.end)
  if (n.kind !== 'other' || !/^[|>]/.test(raw)) return []
  const out: Array<{ text: string; start: number; end: number }> = []
  let offset = n.start
  for (const [i, line] of raw.split('\n').entries()) {
    const lead = line.length - line.trimStart().length, text = line.trim()
    if (i > 0 && text && !text.startsWith('#')) out.push({ text, start: offset + lead, end: offset + lead + text.length })
    offset += line.length + 1
  }
  return out
}

/** Every deploy file's symbols and rows; a file whose YAML does not parse fails, and one read only in part says why. */
export function deployFacts(paths: string[], ctx: DeployContext): { symbols: Fact[]; relationships: Fact[] } {
  const out = { symbols: [] as Fact[], relationships: [] as Fact[] }
  const docs = paths.flatMap((p) => { const text = ctx.read(p); return text === undefined ? [] : [docOf(p, text)] })
  const yaml = (doc: Doc): DocNode | undefined => { try { return parseYaml(doc.text) } catch (e) { ctx.fail(doc.path, e); return undefined } }
  const rel = (type: string, source: string, doc: Doc, start: number, end: number, target: Fact, rule: string, detail: Record<string, string> = {}) => out.relationships.push({ type, origin: 'configuration_adapter', source: { symbol: source }, site: { path: doc.path, range: doc.range(start, end) }, ...target, detail: { ...detail, ...why(rule) } })
  const external = (module: string, name: string): Fact => ({ resolution: 'resolved_external', target: { external: { module, name } } })
  // FR10090: a value holding `;`, a quote, a backslash or a line break is written as a JSON string, so `; ` and `key: ` inside a value never read as a field; plain values are unchanged.
  const quote = (v: string) => (/[;"\\\n\r]/.test(v) ? JSON.stringify(v) : v)
  const sig = (parts: Array<[string, string[]]>) => parts.filter(([, v]) => v.length).map(([k, v]) => `${k}: ${v.map(quote).join(', ')}`).join('; ') || null

  const images = new Map<string, Image>()
  for (const doc of docs) if (DOCKERFILE.test(doc.path)) { const image = dockerfile(doc, ctx, out); if (image) images.set(doc.path, image) }

  // Compose (FR2241): a service builds from its Dockerfile or names its image, depends on the services it lists, and runs its command.
  const composeImages = new Map<string, string>()
  for (const doc of docs.filter((d) => COMPOSE.test(d.path))) {
    const services = at(yaml(doc), 'services'), dir = dirOf(doc.path)
    for (const s of services?.kind === 'object' ? services.members! : []) {
      const id = `${doc.path}#service#${s.key}`, build = at(s.value, 'build'), image = lit(at(s.value, 'image'))
      const ports = items(at(s.value, 'ports')).flatMap((p) => (lit(p) ? [lit(p)!] : lit(at(p, 'published')) ? [`${lit(at(p, 'published'))}:${lit(at(p, 'target')) ?? ''}`] : []))
      out.symbols.push({ local_id: id, path: doc.path, kind: 'service', name: s.key, qualified_name: `${doc.path}:${s.key}`, range: doc.range(s.start, Math.max(s.value.end, s.start + 1)), signature: sig([['image', image ? [image] : []], ['ports', ports], ['environment', keys(at(s.value, 'environment'))]]) })
      if (image) composeImages.set(repoOf(image), id)
      const context = lit(build) ?? (build?.kind === 'object' ? lit(at(build, 'context')) ?? '.' : undefined)
      let built: Image | undefined
      if (build && context !== undefined) {
        const file = join(join(dir, context), lit(at(build, 'dockerfile')) ?? 'Dockerfile'), stage = lit(at(build, 'target'))
        built = images.get(file)
        const target = built && (stage ? built.stages.find((x) => x.alias === stage) : built.final)
        const site = member(s.value, 'build')!
        rel('builds_from', id, doc, site.start, site.value.end, target ? { resolution: 'resolved', target: { symbol: target.id } } : { resolution: 'unresolved', reason: 'dependency_missing' }, 'compose_build', { dockerfile: file, context: join(dir, context) })
      } else if (image) { const site = member(s.value, 'image')!; rel('references', id, doc, site.start, site.value.end, external('docker', image), 'compose_image', { image }) }
      const deps = at(s.value, 'depends_on')
      for (const d of deps?.kind === 'object' ? deps.members!.map((m) => ({ name: m.key, start: m.start, end: m.start + m.key.length })) : items(deps).flatMap((i) => (lit(i) ? [{ name: lit(i)!, start: i.start, end: i.end }] : []))) {
        const target = services!.members!.some((m) => m.key === d.name) ? { resolution: 'resolved', target: { symbol: `${doc.path}#service#${d.name}` } } : { resolution: 'unresolved', reason: 'dependency_missing' }
        rel('depends_on', id, doc, d.start, d.end, target, 'compose_depends_on', { service: d.name })
      }
      // A built service's command runs inside its image, so its paths are read through the image's COPY lines; any other service's from the Compose file's directory.
      const locate = built && context !== undefined ? built.locate(join(dir, context)) : (p: string) => (p.startsWith('/') ? undefined : join(dir, p))
      for (const key of ['entrypoint', 'command']) {
        const m = member(s.value, key)
        if (!m) continue
        const list = items(m.value).map(lit)
        const commands = m.value.kind === 'array' ? (list.every((x) => x !== undefined) ? [list as string[]] : []) : lit(m.value) ? shellCommands(lit(m.value)!) : []
        for (const words of commands) runRows(id, doc, m.start, m.value.end, words, locate, ctx, `compose_${key}`, out)
      }
    }
  }

  // Kubernetes (FR2242): workloads and Services first from every manifest, so a selector matches a workload of any file.
  type K8s = { doc: Doc; root: DocNode; kind: string; name: string; namespace: string; declared?: string; id: string; labels: Map<string, string>; conditional?: string }
  const objects: K8s[] = []
  type Entity = { doc: Doc; root: DocNode; kind: string; name: string; namespace: string; ref: string; id: string }
  const entities: Entity[] = []
  const others = docs.filter((d) => !DOCKERFILE.test(d.path) && !COMPOSE.test(d.path) && !WORKFLOW.test(d.path) && !GITLAB.test(d.path) && !/(^|\/)Makefile$/.test(d.path))
  for (const doc of others) {
    let skipped = 0, unread = 0, otherEntities = 0, index = 0, parsed = 0
    // A file with `{{` is a template (Helm), so a document that does not parse is expected; any other that does not parse is malformed YAML (FR9831),
    // and the valid documents beside it keep their facts (FR9834).
    const templated = /\{\{/.test(doc.text), blocks = templated ? helmBlocks(doc.text) : [], found: K8s[] = [], malformed: Array<{ index: number; e: unknown }> = [], deep: Array<{ index: number; e: unknown }> = []
    for (const text of yamlDocuments(doc.text)) {
      if (!text.trim()) continue
      index++
      let root: DocNode
      try {
        // An unquoted value that starts with `{{ }}` is not YAML; with each action marked, kind and name of a Helm document are still read (FR9920).
        // A list item that is only an action (`- {{ toYaml $c | nindent 8 }}`) with keys under it renders to a mapping, so it is blanked to a bare `-` the keys below belong to (#972).
        try { root = parseYaml(text) } catch (e) {
          if (!templated || e instanceof NestingLimit) throw e
          const marked = text.replace(/\{\{.*?\}\}/g, ACTION)
          try { root = parseYaml(marked) } catch { try { root = parseYaml(text.replace(/^([ \t]*-[ \t]+)\{\{.*\}\}[ \t]*$/gm, (m, dash: string) => dash + ' '.repeat(m.length - dash.length)).replace(/\{\{.*?\}\}/g, ACTION)) } catch { throw e } }
        }
        parsed++
      } catch (e) { if (e instanceof NestingLimit) deep.push({ index, e }); else if (templated) unread++; else malformed.push({ index, e }); continue }
      const kind = lit(at(root, 'kind')), name = lit(at(root, 'metadata', 'name'))
      if (lit(at(root, 'apiVersion'))?.startsWith('backstage.io/')) {
        const namespace = (lit(at(root, 'metadata', 'namespace')) ?? 'default').toLowerCase()
        if (kind && name && BACKSTAGE_KINDS[kind]) entities.push({ doc, root, kind, name, namespace, ref: `${kind.toLowerCase()}:${namespace}/${name.toLowerCase()}`, id: `${doc.path}#backstage#${root.start}` })
        else otherEntities++
        continue
      }
      if (!lit(at(root, 'apiVersion')) || !kind || !(K8S_WORKLOADS.has(kind) || kind === 'Service' || kind === 'Ingress')) { skipped++; continue }
      if (!name) { unread++; continue }
      const template = kind === 'CronJob' ? at(root, 'spec', 'jobTemplate', 'spec', 'template') : at(root, 'spec', 'template')
      const labels = at(template, 'metadata', 'labels'), declared = lit(at(root, 'metadata', 'namespace'))
      // A document under a `{{ if }}`, `with` or `range` is rendered only when the chart says so (FR10000).
      const open = blocks.filter((b) => b.at <= root.start).pop()?.open
      found.push({ doc, root, kind, name, namespace: declared ?? 'default', declared, ...(open?.length ? { conditional: open.join(' and ') } : {}), id: `${doc.path}#${kind}#${root.start}`, labels: new Map((labels?.kind === 'object' ? labels.members! : []).flatMap((m) => (lit(m.value) ? [[m.key, lit(m.value)!] as const] : []))) })
    }
    // A document past the nesting limit is valid YAML the reader declines (`nesting_limit`), never `invalid_yaml` (FR9880); the file fails only when no document was read.
    if (!parsed && malformed.length && !deep.length) { ctx.fail(doc.path, malformed[0]!.e); continue }
    if (!parsed && deep.length && !malformed.length) { ctx.fail(doc.path, deep[0]!.e); continue }
    objects.push(...found)
    const why = (e: unknown) => { const at0 = (e as { offset?: number }).offset ?? 0; return `line ${doc.range(at0, at0 + 1).start_line}: ${(e as Error).message}` }
    for (const [i, { index: n, e }] of malformed.entries()) ctx.partial(doc.path, `document ${n} is not valid YAML (${why(e)}) and is skipped`, i === 0 ? `invalid_yaml:document ${n}: ${why(e)}` : undefined)
    for (const [i, { index: n, e }] of deep.entries()) ctx.partial(doc.path, `document ${n} is valid YAML nested deeper than the ${MAX_DEPTH} levels the reader takes, and is not read`, i === 0 && !malformed.length ? `nesting_limit:document ${n}: ${why(e)}` : undefined)
    if (skipped) ctx.partial(doc.path, `${skipped} document${skipped === 1 ? ' is' : 's are'} not a Deployment, StatefulSet, DaemonSet, Job, CronJob, Service or Ingress and ${skipped === 1 ? 'is' : 'are'} skipped`)
    if (otherEntities) ctx.partial(doc.path, `${otherEntities} Backstage entit${otherEntities === 1 ? 'y is' : 'ies are'} not a Component, API, System, Resource or Group, or ${otherEntities === 1 ? 'has' : 'have'} no literal name, and ${otherEntities === 1 ? 'is' : 'are'} skipped`)
    if (templated) ctx.partial(doc.path, 'templated: values written with {{ ... }} are not read', HELM.test(doc.text) ? 'templated:helm' : 'templated')
    if (unread) ctx.partial(doc.path, `${unread} document${unread === 1 ? '' : 's'} could not be read as literal YAML`)
  }
  for (const o of objects) {
    const workload = K8S_WORKLOADS.has(o.kind)
    const template = o.kind === 'CronJob' ? at(o.root, 'spec', 'jobTemplate', 'spec', 'template') : at(o.root, 'spec', 'template')
    const containers = workload ? items(at(template, 'spec', 'containers')).flatMap((c) => { const m = member(c, 'image'); return m && lit(m.value) ? [{ image: lit(m.value)!, start: m.start, end: m.value.end }] : [] }) : []
    out.symbols.push({ local_id: o.id, path: o.doc.path, kind: workload ? 'workload' : 'service', name: o.name, qualified_name: `${o.doc.path}:${o.kind}/${o.name}`, range: o.doc.range(o.root.start, o.root.end), signature: sig([['kind', [o.kind]], ['namespace', o.declared ? [o.declared] : []], ['image', containers.map((c) => c.image)]]), ...(o.conditional ? { detail: { conditional: o.conditional } } : {}) })
    // The rows such a workload or Service carries say so too (FR10001).
    const ns: Record<string, string> = { ...(o.declared ? { namespace: o.declared } : {}), ...(o.conditional ? { conditional: o.conditional } : {}) }
    // A container image a Compose service names is that service's image: matched by name, so inferred (contract_match).
    for (const c of containers) {
      const service = composeImages.get(repoOf(c.image))
      if (service) out.relationships.push({ type: 'references', origin: 'contract_match', source: { symbol: o.id }, site: { path: o.doc.path, range: o.doc.range(c.start, c.end) }, resolution: 'resolved', target: { symbol: service }, detail: { image: c.image, ...ns, ...why('k8s_image') } })
      else rel('references', o.id, o.doc, c.start, c.end, external('docker', c.image), 'k8s_image', { image: c.image, ...ns })
    }
    if (o.kind === 'Service') {
      const selector = member(at(o.root, 'spec'), 'selector'), pairs = (selector?.value.kind === 'object' ? selector.value.members! : []).flatMap((m) => (lit(m.value) ? [[m.key, lit(m.value)!] as const] : []))
      if (!selector || !pairs.length) continue
      const matched = objects.filter((w) => K8S_WORKLOADS.has(w.kind) && w.namespace === o.namespace && pairs.every(([k, v]) => w.labels.get(k) === v))
      const detail = { selector: pairs.map(([k, v]) => `${k}=${v}`).join(','), ...(o.conditional ? { conditional: o.conditional } : {}) }
      for (const w of matched) rel('exposes', o.id, o.doc, selector.start, selector.value.end, { resolution: 'resolved', target: { symbol: w.id } }, 'k8s_selector', detail)
      if (!matched.length) rel('exposes', o.id, o.doc, selector.start, selector.value.end, { resolution: 'unresolved', reason: 'dependency_missing' }, 'k8s_selector', detail)
    }
    if (o.kind === 'Ingress') {
      const backends = [at(o.root, 'spec', 'defaultBackend'), ...items(at(o.root, 'spec', 'rules')).flatMap((r) => items(at(r, 'http', 'paths')).map((p) => at(p, 'backend')))]
      for (const b of backends) {
        const m = member(at(b, 'service'), 'name') ?? member(b, 'serviceName'), name = lit(m?.value)
        if (!m || !name) continue
        const target = objects.find((s) => s.kind === 'Service' && s.name === name && s.namespace === o.namespace)
        rel('exposes', o.id, o.doc, m.start, m.value.end, target ? { resolution: 'resolved', target: { symbol: target.id } } : { resolution: 'unresolved', reason: 'dependency_missing' }, 'k8s_ingress', { service: name, ...(o.conditional ? { conditional: o.conditional } : {}) })
      }
    }
  }

  // Backstage (FR9802 to FR9805): each entity is a symbol; spec.owner is owned_by, providesApis, consumesApis and dependsOn are edges, and an API's
  // definition file is linked. A reference to an entity no file here declares names it as a backstage external, never a guess; nothing is fetched.
  const byRef = new Map<string, Entity[]>()
  for (const e of entities) byRef.set(e.ref, [...(byRef.get(e.ref) ?? []), e])
  for (const e of entities) {
    const meta = at(e.root, 'metadata'), spec = at(e.root, 'spec')
    const annotation = lit(at(meta, 'annotations', 'backstage.io/source-location'))
    // The component's source: where its annotation says, else the directory holding the catalog file.
    const location = e.kind === 'Component' || e.kind === 'API' ? annotation ?? (dirOf(e.doc.path) || '.') : undefined
    out.symbols.push({ local_id: e.id, path: e.doc.path, kind: BACKSTAGE_KINDS[e.kind], name: e.name, qualified_name: e.ref, range: e.doc.range(e.root.start, Math.max(e.root.end, e.root.start + 1)), signature: sig([['kind', [e.kind]], ['type', [lit(at(spec, 'type')) ?? ''].filter(Boolean)], ['lifecycle', [lit(at(spec, 'lifecycle')) ?? ''].filter(Boolean)], ['location', location === undefined ? [] : [location]], ['title', [lit(at(meta, 'title')) ?? ''].filter(Boolean)]]) })
    /** An entity ref as Backstage reads it: `[kind:][namespace/]name`, kind and namespace defaulting, compared in lower case. */
    const refOf = (text: string, defaultKind: string) => { const m = /^(?:([^:/]+):)?(?:([^:/]+)\/)?([^:/]+)$/.exec(text.trim()); return m ? `${(m[1] ?? defaultKind).toLowerCase()}:${(m[2] ?? e.namespace).toLowerCase()}/${m[3]!.toLowerCase()}` : undefined }
    const edge = (type: string, relation: string, start: number, end: number, text: string | undefined, defaultKind: string) => {
      const ref = text === undefined ? undefined : refOf(text, defaultKind)
      if (!ref) return
      // Two files that declare one ref leave it ambiguous between both, never the one read last.
      const hits = byRef.get(ref) ?? []
      rel(type, e.id, e.doc, start, end, hits.length > 1 ? { resolution: 'ambiguous', candidates: hits.map((h) => h.id) } : hits[0] ? { resolution: 'resolved', target: { symbol: hits[0].id } } : external('backstage', ref), 'backstage_relation', { relation, ref })
    }
    const owner = member(spec, 'owner')
    if (owner) edge('owned_by', 'owner', owner.start, owner.value.end, lit(owner.value), 'group')
    for (const [key, type, kind] of [['providesApis', 'references', 'api'], ['consumesApis', 'depends_on', 'api'], ['dependsOn', 'depends_on', 'component']] as const) {
      for (const i of items(at(spec, key))) edge(type, key, i.start, i.end, lit(i), kind)
    }
    const definition = e.kind === 'API' ? at(spec, 'definition') : undefined
    const placeholder = definition?.kind === 'object' ? definition.members!.find((m) => ['$text', '$json', '$yaml', '$openapi', '$asyncapi'].includes(m.key)) : undefined
    const target = lit(placeholder?.value)
    if (placeholder && target) {
      const site = [placeholder.start, placeholder.value.end] as const, detail = { relation: 'definition', ref: target }
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) rel('references', e.id, e.doc, ...site, { resolution: 'unresolved', reason: 'outside_capability' }, 'backstage_definition', detail)
      else {
        const file = join(dirOf(e.doc.path), target)
        rel('references', e.id, e.doc, ...site, ctx.files.has(file) ? { resolution: 'resolved', target: { file } } : { resolution: 'unresolved', reason: 'dependency_missing' }, 'backstage_definition', detail)
      }
    }
  }

  // CI (FR2243): each job runs the repository scripts, package scripts and Make targets its run: or script: lines name; actions it uses are external.
  const ciRuns = (id: string, doc: Doc, n: DocNode | undefined, cwd: string, rule: string) => {
    for (const line of n ? (n.kind === 'array' ? n.items!.flatMap((i) => scriptLines(doc, i)) : scriptLines(doc, n)) : []) {
      for (const words of shellCommands(line.text)) runRows(id, doc, line.start, line.end, words, (p) => (p.startsWith('/') ? undefined : join(cwd, p)), ctx, rule, out)
    }
  }
  for (const doc of docs.filter((d) => WORKFLOW.test(d.path))) {
    const root = yaml(doc), jobs = at(root, 'jobs'), base = lit(at(root, 'defaults', 'run', 'working-directory'))
    for (const j of jobs?.kind === 'object' ? jobs.members! : []) {
      const id = `${doc.path}#job#${j.key}`, steps = items(at(j.value, 'steps'))
      out.symbols.push({ local_id: id, path: doc.path, kind: 'job', name: j.key, qualified_name: `${doc.path}:${j.key}`, range: doc.range(j.start, Math.max(j.value.end, j.start + 1)), signature: sig([['runs-on', lit(at(j.value, 'runs-on')) ? [lit(at(j.value, 'runs-on'))!] : []], ['environment', [...new Set([...keys(at(j.value, 'env')), ...steps.flatMap((s) => keys(at(s, 'env')))])]]]) })
      const cwd = lit(at(j.value, 'defaults', 'run', 'working-directory')) ?? base ?? ''
      // A reusable workflow or action is named, not followed.
      for (const u of [member(j.value, 'uses'), ...steps.map((s) => member(s, 'uses'))]) if (u && lit(u.value)) rel('references', id, doc, u.start, u.value.end, external('github-actions', lit(u.value)!), 'workflow_uses')
      for (const s of steps) ciRuns(id, doc, at(s, 'run'), join(cwd, lit(at(s, 'working-directory')) ?? ''), 'workflow_run')
    }
  }
  const RESERVED = new Set(['default', 'include', 'stages', 'variables', 'workflow', 'image', 'services', 'cache', 'before_script', 'after_script'])
  for (const doc of docs.filter((d) => GITLAB.test(d.path))) {
    const root = yaml(doc)
    for (const j of root?.kind === 'object' ? root.members! : []) {
      if (RESERVED.has(j.key) || j.key.startsWith('.') || !member(j.value, 'script')) continue
      const id = `${doc.path}#job#${j.key}`
      out.symbols.push({ local_id: id, path: doc.path, kind: 'job', name: j.key, qualified_name: `${doc.path}:${j.key}`, range: doc.range(j.start, Math.max(j.value.end, j.start + 1)), signature: sig([['environment', keys(at(j.value, 'variables'))]]) })
      ciRuns(id, doc, at(j.value, 'script'), '', 'gitlab_script')
    }
  }
  return out
}
