// Environment variables as symbols (FR2260 to FR2267): every literal-name read of a variable in code, from the symbol that encloses it, and
// every place in the repository that defines one, each linked to one `env_var` symbol per name. Facts only the whole repository can see,
// so the pass runs once after the adapters, over captured text and the symbols they declared, as the doc links do.
//
// No value is ever kept (FR2263): a file no adapter reads (a `.env`, Compose, a workflow, a Kubernetes manifest, a Dockerfile) is captured
// as a copy with every byte but its variable names and newlines blanked, and every site cites a name's bytes alone.
import { isUtf8 } from 'node:buffer'
import type Database from 'better-sqlite3'
import { isMap, isScalar, isSeq, parseAllDocuments, Scalar } from 'yaml'
import { sha256 } from '../core/hash.js'
import { hostingType } from '../links/index.js'

/** Part of snapshot identity: a change to the read or definition rules indexes again. */
export const ENV_VARS_VERSION = '4'

/** A name, or a dynamic read's expression, and its char offset in the text it was found in. */
type At = { name: string; at: number; dynamic?: true; /** The bytes of the text the name stands for, when it is not the name itself. */ len?: number }
export type Site = { path: string; line: number; start_byte: number; end_byte: number }
export type EnvRow = { type: 'reads_env' | 'defines_env' | 'defines_config'; name: string | null; source: { kind: 'symbol' | 'file'; id: string }; site: Site; origin: string; detail?: Record<string, string> }

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const NAME = /^[A-Za-z_]\w*$/
const DOTENV = /^\.env(\..+)?$/
const COMPOSE = /^(docker-)?compose(\.[\w.-]+)?\.ya?ml$/i
const WORKFLOW = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/
/** Marathon and DCOS app definitions: JSON under a `marathon` or `dcos` directory, or named for one, whose `env` objects name variables (#994). */
const MARATHON = /(^|\/)(?:(?:dcos|marathon)[^/]*\/(?:.*\/)?[^/]+|marathon[^/]*)\.json$/i
const DOCKERFILE = /^(Dockerfile|Containerfile)(\..+)?$|\.(dockerfile|containerfile)$/i
/** `appsettings.json` and its environment variants (`appsettings.Production.json`): the environment is the second group (#883). */
const APPSETTINGS = /^appsettings(?:\.([^.]+))?\.json$/i

/** Whether a file no adapter reads may define variables, by its name; whether it does decides if it is captured. */
export const envCandidate = (p: string) => DOTENV.test(base(p)) || APPSETTINGS.test(base(p)) || DOCKERFILE.test(base(p)) || /\.ya?ml$/i.test(p) || MARATHON.test(p)
/** A discovered file no adapter reads that may define variables: the indexer and the freshness check read the same ones. */
export const isEnvDefiner = (d: { path: string; status: string; detail: string | null }) => d.status === 'unsupported' && !!d.detail?.startsWith('no_adapter:') && envCandidate(d.path)

/** Char offset to line and byte, for offsets asked in ascending order (a lower one starts again). */
function locator(text: string) {
  let i = 0, byte = 0, line = 1
  return (at: number) => {
    if (at < i) { i = 0; byte = 0; line = 1 }
    for (; i < at; i++) {
      const c = text.charCodeAt(i)
      if (c === 10) line++
      byte += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? (i++, 4) : 3
    }
    return { line, byte }
  }
}
const sitesOf = (p: string, text: string, found: At[]) => {
  const loc = locator(text)
  return [...found].sort((a, b) => a.at - b.at).map((f) => { const s = loc(f.at); return { ...f, site: { path: p, line: s.line, start_byte: s.byte, end_byte: s.byte + (f.len ?? Buffer.byteLength(f.name)) } } })
}

/** Lines of a `.env` file: `NAME=` or `export NAME=`; a quoted value that runs over lines hides the lines it covers. */
function dotenv(text: string): At[] {
  const out: At[] = []
  let open: string | null = null, offset = 0
  const closes = (s: string, q: string) => s.replace(/\\./g, '').includes(q)
  for (const line of text.split('\n')) {
    if (open) { if (closes(line, open)) open = null }
    else {
      const m = /^(\s*(?:export\s+)?)([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line)
      if (m) { out.push({ name: m[2]!, at: offset + m[1]!.length }); const v = m[3]!; if ((v[0] === '"' || v[0] === "'") && !closes(v.slice(1), v[0])) open = v[0] }
    }
    offset += line.length + 1
  }
  return out
}

/**
 * The leaf keys of an appsettings file, as the configuration system flattens them: `A:B` for a nested object, `A:0` for an array item (comments and
 * trailing commas are allowed, as the host's JSON reader allows them). A key's site is its last segment's text; an array item has no key text, so it
 * takes the key of the array. Throws on text that is not JSON, which leaves the file unread.
 * shortcut: a key written with an escape is named by its decoded text but cited by its raw bytes; 20,000 keys is the most one file defines.
 */
function appsettingsKeys(text: string): At[] {
  const out: At[] = []
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const bad = (): never => { throw new Error('not JSON') }
  const ws = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++
      if (text.startsWith('//', i)) { const e = text.indexOf('\n', i); i = e < 0 ? text.length : e }
      else if (text.startsWith('/*', i)) { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 2 }
      else return
    }
  }
  const str = () => {
    if (text[i] !== '"') bad()
    const start = i + 1
    for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++
    if (i >= text.length) bad()
    i++
    return { raw: text.slice(start, i - 1), at: start }
  }
  const value = (path: string, key: { at: number; len: number } | null, depth: number): void => {
    if (depth > 64) bad()
    ws()
    const c = text[i]
    if (c === '{') {
      for (i++; ; ) {
        ws()
        if (text[i] === '}') { i++; return }
        const k = str()
        ws()
        if (text[i++] !== ':') bad()
        let name = k.raw
        try { name = JSON.parse(`"${k.raw}"`) as string } catch { /* the raw text stands for the key */ }
        value(path ? `${path}:${name}` : name, { at: k.at, len: Buffer.byteLength(k.raw) }, depth + 1)
        ws()
        if (text[i] === ',') i++
        else if (text[i] !== '}') bad()
      }
    }
    if (c === '[') {
      let n = 0
      for (i++; ; ) {
        ws()
        if (text[i] === ']') { i++; return }
        value(path ? `${path}:${n++}` : String(n++), key, depth + 1)
        ws()
        if (text[i] === ',') i++
        else if (text[i] !== ']') bad()
      }
    }
    if (c === '"') str()
    else { const m = /^[^\s,\]}/]+/.exec(text.slice(i, i + 64)); if (!m) bad(); i += m![0].length }
    if (path && key) { if (out.length >= 20000) bad(); out.push({ name: path, at: key.at, len: key.len }) }
  }
  value('', null, 0)
  ws()
  if (i < text.length) bad()
  return out
}

/** `ENV A=1 B=2`, legacy `ENV A 1` and `ARG A[=d]`, continued lines included; quoted values are skipped. */
function dockerfile(text: string): At[] {
  const out: At[] = []
  let offset = 0, cont: string | null = null
  for (const line of text.split('\n')) {
    const m: { ins: string; at: number } | null = cont ? { ins: cont, at: 0 } : ((x) => (x ? { ins: x[2]!.toUpperCase(), at: x[1]!.length } : null))(/^(\s*(ENV|ARG)\s+)/i.exec(line))
    if (m) {
      const rest = line.slice(m.at).replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => ' '.repeat(q.length))
      if (m.ins === 'ARG' || (!cont && !/^\S*=/.test(rest))) { const n = /^\s*([A-Za-z_]\w*)/.exec(rest); if (n) out.push({ name: n[1]!, at: offset + m.at + n[0].length - n[1]!.length }) }
      else for (const t of rest.matchAll(/(^|\s)([A-Za-z_]\w*)=/g)) out.push({ name: t[2]!, at: offset + m.at + t.index! + t[1]!.length })
      cont = /\\\s*$/.test(line) ? m.ins : null
    } else cont = null
    offset += line.length + 1
  }
  return out
}

/** Compose `environment` (a map, or a list of `NAME=value`), workflow `env` maps, and Kubernetes `env` lists of `name`. */
function yamlNames(p: string, text: string): At[] {
  if (!/env/.test(text)) return []
  const compose = COMPOSE.test(base(p)), workflow = WORKFLOW.test(p), marathon = MARATHON.test(p), out: At[] = []
  const at = (n: unknown, name: string) => {
    if (!isScalar(n) || !n.range || !NAME.test(name)) return
    out.push({ name, at: n.range[0] + (n.type === Scalar.QUOTE_DOUBLE || n.type === Scalar.QUOTE_SINGLE ? 1 : 0) })
  }
  const walk = (n: unknown, f: (key: string, value: unknown) => void): void => {
    if (isMap(n)) for (const it of n.items) { if (isScalar(it.key)) f(String(it.key.value), it.value); walk(it.value, f) }
    else if (isSeq(n)) for (const it of n.items) walk(it, f)
  }
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length) continue
    const root = doc.contents
    if (compose) walk(root, (k, v) => {
      if (k !== 'environment') return
      if (isMap(v)) for (const it of v.items) at(it.key, String((it.key as Scalar).value))
      else if (isSeq(v)) for (const it of v.items) if (isScalar(it)) at(it, String(it.value).split('=')[0]!)
    })
    else if (workflow || marathon) walk(root, (k, v) => { if (k === 'env' && isMap(v)) for (const it of v.items) at(it.key, String((it.key as Scalar).value)) })
    else if (isMap(root) && root.has('apiVersion') && root.has('kind')) walk(root, (k, v) => {
      if (k === 'env' && isSeq(v)) for (const it of v.items) if (isMap(it)) { const n = it.get('name', true); if (isScalar(n)) at(n, String(n.value)) }
    })
  }
  return out
}

/**
 * The reads of a workflow's variables: a `run:` script's `$NAME` or `${NAME}`, and a `${{ env.NAME }}` anywhere in a step, for a name the
 * workflow, its job or that step sets with `env:` (#994). A name nothing in scope sets is left out.
 */
function workflowReads(text: string): At[] {
  if (!/env/.test(text)) return []
  const out = new Map<number, At>()
  const keys = (m: unknown) => (isMap(m) ? m.items.flatMap((it) => (isScalar(it.key) ? [String(it.key.value)] : [])) : [])
  const raw = (n: unknown) => { const r = (n as { range?: [number, number, number] | null } | null | undefined)?.range; return r ? { from: r[0], text: text.slice(r[0], r[1]) } : undefined }
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length || !isMap(doc.contents)) continue
    const top = keys(doc.contents.get('env', true)), jobs = doc.contents.get('jobs', true)
    if (!isMap(jobs)) continue
    for (const job of jobs.items) {
      const steps = isMap(job.value) ? job.value.get('steps', true) : undefined
      if (!isSeq(steps)) continue
      const inJob = [...top, ...keys((job.value as { get(k: string, b: boolean): unknown }).get('env', true))]
      for (const step of steps.items) {
        if (!isMap(step)) continue
        const scope = new Set([...inJob, ...keys(step.get('env', true))])
        const whole = raw(step), run = raw(step.get('run', true))
        if (whole) for (const m of whole.text.matchAll(/\$\{\{\s*env\.([A-Za-z_]\w*)/g)) if (scope.has(m[1]!)) out.set(whole.from + m.index! + m[0].length - m[1]!.length, { name: m[1]!, at: whole.from + m.index! + m[0].length - m[1]!.length })
        if (run) for (const m of run.text.matchAll(/\$\{?([A-Za-z_]\w*)/g)) if (scope.has(m[1]!)) out.set(run.from + m.index! + m[0].length - m[1]!.length, { name: m[1]!, at: run.from + m.index! + m[0].length - m[1]!.length })
      }
    }
  }
  return [...out.values()]
}

/** The index of the bracket closing the one at `open`, past nested brackets and quoted strings; the end of the text when none does. */
function closing(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    const c = s[i]!
    if (c === '"' || c === "'" || c === '`') { for (i++; i < s.length && s[i] !== c && s[i] !== '\n'; i++) if (s[i] === '\\') i++; continue }
    if ('{[('.includes(c)) depth++
    else if ('}])'.includes(c) && --depth === 0) return i
  }
  return s.length
}

const MAP_KEYS = new Set(['environmentvariables', 'variables', 'appsettings'])
const LIST_KEYS = new Set(['env', 'envs', 'environment'])
/**
 * The variables a hosting resource's block sets, in HCL or a Pulumi program: the keys of an `environment_variables`, `variables` or
 * `app_settings` map (Lambda's `environment { variables = {...} }` included), and each `name` of an `env`, `envs` or `environment` list or
 * block (ECS container definitions, Cloud Run).
 */
export function blockNames(block: string): At[] {
  const out = new Map<number, At>()
  const key = /\s*(["']?)([A-Za-z_]\w*)\1\s*(?:=(?![=>])|:(?!:))/y
  for (const m of block.matchAll(/(["']?)([A-Za-z_]\w*)\1\s*[=:]?\s*([{[])/g)) {
    const k = m[2]!.toLowerCase().replace(/_/g, ''), open = m.index! + m[0].length - 1, close = closing(block, open)
    if (MAP_KEYS.has(k)) {
      let depth = 0
      const entry = (i: number) => { key.lastIndex = i; const e = key.exec(block); if (e) out.set(e.index + e[0].indexOf(e[2]!), { name: e[2]!, at: e.index + e[0].indexOf(e[2]!) }) }
      for (let i = open; i < close; i++) {
        const c = block[i]!
        if (depth === 1 && (c === ',' || c === '\n')) entry(i + 1)
        if (c === '"' || c === "'") { for (i++; i < close && block[i] !== c && block[i] !== '\n'; i++) if (block[i] === '\\') i++; continue }
        if ('{[('.includes(c) && ++depth === 1) entry(i + 1)
        else if ('}])'.includes(c)) depth--
      }
    } else if (LIST_KEYS.has(k)) for (const n of block.slice(open, close).matchAll(/\bname\s*[=:]\s*(["'])([A-Za-z_]\w*)\1/g)) out.set(open + n.index! + n[0].length - n[2]!.length - 1, { name: n[2]!, at: open + n.index! + n[0].length - n[2]!.length - 1 })
  }
  return [...out.values()]
}

/** What a file no adapter reads defines, by its kind. */
export function definitions(p: string, text: string): Array<At & { site: Site; form: string }> {
  const b = base(p)
  if (WORKFLOW.test(p)) return [...sitesOf(p, text, yamlNames(p, text)).map((s) => ({ ...s, form: 'workflow' })), ...sitesOf(p, text, workflowReads(text)).map((s) => ({ ...s, form: 'workflow_read' }))]
  const [form, found] = APPSETTINGS.test(b) ? ['appsettings', appsettingsKeys(text)] : DOTENV.test(b) ? ['dotenv', dotenv(text)] : DOCKERFILE.test(b) ? ['dockerfile', dockerfile(text)]
    : [COMPOSE.test(b) ? 'compose' : MARATHON.test(p) ? 'marathon' : 'kubernetes', yamlNames(p, text)]
  return sitesOf(p, text, found).map((s) => ({ ...s, form }))
}

/** A definer file as the snapshot keeps it: its names, and a copy with every other byte blanked, which is all that is stored (FR2263). */
export function envFile(p: string, bytes: Buffer): { blob: Buffer; hash: string; defs: Array<At & { site: Site; form: string }> } | undefined {
  if (!envCandidate(p) || !isUtf8(bytes)) return undefined
  let defs: ReturnType<typeof definitions>
  try { defs = definitions(p, bytes.toString('utf8')) } catch { return undefined }
  if (!defs.length) return undefined
  const blob = Buffer.alloc(bytes.length, 0x20)
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) blob[i] = 10
  for (const d of defs) bytes.copy(blob, d.site.start_byte, d.site.start_byte, d.site.end_byte)
  return { blob, hash: sha256(blob), defs }
}

const JS = ['typescript', 'javascript', 'vue', 'svelte', 'astro']
const ENV_OBJ = String.raw`\b(?:process\.env|import\.meta\.env)`
const LIT = (q: string) => String.raw`${q}(?<name>[A-Za-z_]\w*)${q.startsWith('(') ? '\\1' : q}`
/** The standard library's read forms (docs/proofmesh/languages.md): `name` is a literal name, `expr` what a dynamic read passes instead. */
const RULES: Array<{ langs: string[]; needle: string; re: RegExp }> = [
  { langs: JS, needle: 'env', re: new RegExp(String.raw`${ENV_OBJ}\??\.(?<name>[A-Za-z_$][\w$]*)`, 'dg') },
  { langs: JS, needle: 'env', re: new RegExp(String.raw`${ENV_OBJ}\s*(?:\?\.)?\[\s*(?:${LIT("(['\"`])")}|(?<expr>[^\]]*))\s*\]`, 'dg') },
  { langs: ['python'], needle: 'environ', re: new RegExp(String.raw`\bos\.environ\s*\[\s*(?:${LIT(`(['"])`)}|(?<expr>[^\]]*))\s*\]`, 'dg') },
  { langs: ['python'], needle: 'os.', re: new RegExp(String.raw`\bos\.(?:environ\.get|getenv)\s*\(\s*(?:${LIT(`(['"])`)}(?=\s*[,)])|(?<expr>[^,)]*))`, 'dg') },
  { langs: ['csharp'], needle: 'GetEnvironmentVariable', re: new RegExp(String.raw`\b(?:System\.)?Environment\.GetEnvironmentVariable\s*\(\s*(?:@?${LIT('"')}(?=\s*[,)])|(?<expr>[^,)]*))`, 'dg') },
  { langs: ['go'], needle: 'os.', re: new RegExp(String.raw`\bos\.(?:Getenv|LookupEnv)\s*\(\s*(?:${LIT('"')}(?=\s*\))|(?<expr>[^)]*))`, 'dg') },
  { langs: ['java'], needle: 'getenv', re: new RegExp(String.raw`\bSystem\.getenv\s*\(\s*(?:${LIT('"')}(?=\s*\))|(?<expr>[^)]*))`, 'dg') },
  { langs: ['ruby'], needle: 'ENV', re: new RegExp(String.raw`\bENV\s*\[\s*(?:${LIT(`(['"])`)}|(?<expr>[^\]]*))\s*\]`, 'dg') },
  { langs: ['ruby'], needle: 'ENV', re: new RegExp(String.raw`\bENV\.fetch\s*\(\s*(?:${LIT(`(['"])`)}(?=\s*[,)])|(?<expr>[^,)]*))`, 'dg') },
  { langs: ['php'], needle: 'getenv', re: new RegExp(String.raw`(?<![\w$>:])getenv\s*\(\s*(?:${LIT(`(['"])`)}(?=\s*[,)])|(?<expr>[^,)]*))`, 'dg') },
  { langs: ['php'], needle: '$_ENV', re: new RegExp(String.raw`\$_ENV\s*\[\s*(?:${LIT(`(['"])`)}|(?<expr>[^\]]*))\s*\]`, 'dg') },
  { langs: ['rust'], needle: 'env', re: new RegExp(String.raw`\b(?:std::)?env::var(?:_os)?\s*\(\s*(?:${LIT('"')}(?=\s*\))|(?<expr>[^)]*))`, 'dg') },
  { langs: ['rust'], needle: 'env!', re: new RegExp(String.raw`\b(?:option_)?env!\s*\(\s*${LIT('"')}`, 'dg') },
]
export const READ_LANGUAGES = new Set(RULES.flatMap((r) => r.langs))

/** Comments blanked to spaces, char for char, so a read written in one is not taken for code; strings stay, as a read names its variable in one. */
function stripComments(text: string, language: string): string {
  const hash = ['python', 'ruby', 'php'].includes(language), slash = language !== 'python' && language !== 'ruby'
  const parts: string[] = []
  let last = 0
  const special = hash && slash ? /["'`]|\/\/|\/\*|#/g : hash ? /["'`]|#/g : /["'`]|\/\/|\/\*/g
  for (let m = special.exec(text); m; m = special.exec(text)) {
    const i = m.index, c = m[0]
    let end: number
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1
      special.lastIndex = j + 1
      continue
    }
    if (c === '/*') { const e = text.indexOf('*/', i + 2); end = e < 0 ? text.length : e + 2 } else { const e = text.indexOf('\n', i); end = e < 0 ? text.length : e }
    parts.push(text.slice(last, i), text.slice(i, end).replace(/[^\n]/g, ' '))
    last = special.lastIndex = end
  }
  parts.push(text.slice(last))
  return parts.join('')
}

/**
 * A pydantic-settings class reads each of its fields from the variable of that name in capitals, after its `env_prefix`; the read sits at
 * the field. shortcut: only a class that names BaseSettings as a base, and a field's own `alias` or `env` is not read.
 */
function settingsReads(code: string): At[] {
  const out: At[] = []
  for (const m of code.matchAll(/^class\s+\w+\s*\([^)\n]*\bBaseSettings\b[^)\n]*\)\s*:[^\n]*\n((?:[ \t]+[^\n]*\n|[ \t]*\n)*)/gm)) {
    const body = m[1]!, start = m.index! + m[0].length - body.length
    const prefix = /\benv_prefix\s*=\s*(['"])(\w*)\1/.exec(body)?.[2] ?? '', indent = /^[ \t]+/m.exec(body)?.[0]
    if (!indent) continue
    for (const f of body.matchAll(new RegExp(String.raw`^${indent}([A-Za-z]\w*)\s*:(?!=)(?![^\n]*\bClassVar\b)`, 'gm'))) {
      if (f[1] !== 'model_config') out.push({ name: (prefix + f[1]).toUpperCase(), at: start + f.index! + indent.length, len: f[1]!.length })
    }
  }
  return out
}

/** The reads of one source file: each literal name, and each dynamic read with the expression it passes. */
export function reads(p: string, language: string, text: string): Array<At & { site: Site }> {
  const rules = RULES.filter((r) => r.langs.includes(language) && text.includes(r.needle))
  if (!rules.length && !(language === 'python' && text.includes('BaseSettings'))) return []
  const code = stripComments(text, language), out: At[] = language === 'python' && text.includes('BaseSettings') ? settingsReads(code) : []
  for (const r of rules) for (const m of code.matchAll(r.re)) {
    const g = m.indices!.groups!
    if (m.groups!.name) out.push({ name: m.groups!.name, at: g.name![0] })
    else if (m.groups!.expr?.trim()) { const e = m.groups!.expr, lead = e.length - e.trimStart().length; out.push({ name: e.trim(), at: g.expr![0] + lead, dynamic: true }) }
  }
  // `const { A, B: b, C = 'x' } = process.env` reads A, B and C; a rest element reads every variable.
  if (JS.includes(language)) for (const m of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s*\{(?<list>[^}]*)\}\s*=\s*(?:process\.env|import\.meta\.env)\b`, 'dg'))) {
    let at = m.indices!.groups!.list![0]
    for (const part of m.groups!.list!.split(',')) {
      const e = /^\s*(\.\.\.\s*)?([A-Za-z_$][\w$]*)/.exec(part)
      if (e) out.push(e[1] ? { name: part.trim(), at: at + part.length - part.trimStart().length, dynamic: true } : { name: e[2]!, at: at + e[0].length - e[2]!.length })
      at += part.length + 1
    }
  }
  return sitesOf(p, text, out)
}

/** Top-level comma-separated parts of a parameter or argument list, with each part's offset. */
function splitTop(s: string): Array<{ text: string; at: number }> {
  const out: Array<{ text: string; at: number }> = []
  let depth = 0, start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '"' || c === "'" || c === '`') { for (i++; i < s.length && s[i] !== c; i++) if (s[i] === '\\') i++; continue }
    if ('([{<'.includes(c)) depth++
    else if (')]}>'.includes(c) && !(c === '>' && s[i - 1] === '=')) depth--
    else if (c === ',' && depth === 0) { out.push({ text: s.slice(start, i), at: start }); start = i + 1 }
  }
  if (s.slice(start).trim()) out.push({ text: s.slice(start), at: start })
  return out
}

type Source = { path: string; language: string; hash: string }
const CODE_KINDS = ['function', 'method', 'constructor', 'property', 'field', 'variable', 'class', 'struct', 'interface', 'enum', 'module', 'namespace']
const precise = (tier: string | null) => !!tier && (tier.startsWith('precise:') || tier.startsWith('scip:'))

/**
 * Every row of the pass: reads in each source file from the innermost symbol that encloses them (the file when none does), definitions in
 * the captured definer files and in hosting resources' blocks, and, in a precise tier, each call of a one-level wrapper (`env('X')` where
 * `env` reads `process.env[key]` with its parameter) as a read at the call with `detail.via`. A dynamic read is unresolved `dynamic_name`.
 */
export function envRows(db: Database.Database, sources: Source[], definers: Array<{ path: string; defs: ReturnType<typeof definitions> }>, read: (hash: string) => Buffer | undefined): { rows: EnvRow[]; incomplete: string[] } {
  const rows: EnvRow[] = []
  const files = new Map((db.prepare("select id, path, json_extract(capabilities, '$.tier') as tier from file").all() as Array<{ id: string; path: string; tier: string | null }>).map((f) => [f.path, f]))
  const inFile = db.prepare(`select id, kind, qualified_name, start_byte, end_byte from symbol where file_id = ? and kind in (${CODE_KINDS.map(() => '?').join(',')})`)
  type Sym = { id: string; kind: string; qualified_name: string; start_byte: number; end_byte: number }
  const wrappers = new Map<string, { index: number; qualified_name: string }>()
  const incomplete = new Set<string>()
  for (const s of sources) {
    const bytes = read(s.hash), found = bytes ? reads(s.path, s.language, bytes.toString('utf8')) : []
    if (!found.length) continue
    const f = files.get(s.path)!, syms = inFile.all(f.id, ...CODE_KINDS) as Sym[]
    for (const r of found) {
      const enclosing = syms.filter((x) => x.start_byte <= r.site.start_byte && r.site.end_byte <= x.end_byte).sort((a, b) => a.end_byte - a.start_byte - (b.end_byte - b.start_byte))[0]
      const source = enclosing ? { kind: 'symbol' as const, id: enclosing.id } : { kind: 'file' as const, id: f.id }
      if (!r.dynamic) { rows.push({ type: 'reads_env', name: r.name, source, site: r.site, origin: 'syntax' }); continue }
      incomplete.add(s.path)
      rows.push({ type: 'reads_env', name: null, source, site: r.site, origin: 'syntax', detail: { expression: r.name.slice(0, 80) } })
      // A function that reads the variable its parameter names is a wrapper; its calls are read at their sites below.
      if (!enclosing || !precise(f.tier) || !['function', 'method', 'variable'].includes(enclosing.kind) || !/^[A-Za-z_$][\w$]*$/.test(r.name)) continue
      const decl = bytes!.subarray(enclosing.start_byte, enclosing.end_byte).toString('utf8'), open = decl.indexOf('(')
      if (open < 0) continue
      const params = splitTop(decl.slice(open + 1, closing(decl, open))).map((x) => x.text.replace(/=[\s\S]*$/, '').trim()).filter((x) => !/^(self|cls|this)\b/.test(x))
      const index = params.findIndex((x) => (x.match(/[A-Za-z_$][\w$]*/g) ?? ([] as string[])).includes(r.name))
      if (index >= 0) wrappers.set(enclosing.id, { index, qualified_name: enclosing.qualified_name })
    }
  }
  if (wrappers.size) {
    const calls = db.prepare(`select a.source_kind, a.source_id, a.target_id, e.start_byte, e.start_line, f.path, f.content_hash from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
      where a.type = 'calls' and a.resolution = 'resolved' and a.target_id in (${[...wrappers.keys()].map(() => '?').join(',')}) order by f.path, e.start_byte`).all(...wrappers.keys()) as Array<{ source_kind: 'symbol' | 'file'; source_id: string; target_id: string; start_byte: number; start_line: number; path: string; content_hash: string | null }>
    for (const c of calls) {
      const bytes = c.content_hash && precise(files.get(c.path)?.tier ?? null) ? read(c.content_hash) : undefined
      if (!bytes) continue
      const s = bytes.subarray(c.start_byte, c.start_byte + 4096).toString('utf8'), open = s.indexOf('(')
      const w = wrappers.get(c.target_id)!, arg = open < 0 ? undefined : splitTop(s.slice(open + 1, closing(s, open)))[w.index]
      const lit = arg && /^(\s*)(['"`])([A-Za-z_]\w*)\2\s*$/.exec(arg.text)
      if (!lit) continue
      const at = open + 1 + arg.at + lit[1]!.length + 1, start = c.start_byte + Buffer.byteLength(s.slice(0, at))
      rows.push({ type: 'reads_env', name: lit[3]!, source: { kind: c.source_kind, id: c.source_id }, site: { path: c.path, line: c.start_line + (s.slice(0, at).match(/\n/g)?.length ?? 0), start_byte: start, end_byte: start + lit[3]!.length }, origin: 'semantic_resolver', detail: { via: w.qualified_name } })
    }
  }
  for (const d of definers) for (const x of d.defs) {
    const source = { kind: 'file' as const, id: files.get(d.path)!.id }
    if (x.form === 'workflow_read') { rows.push({ type: 'reads_env', name: x.name, source, site: x.site, origin: 'syntax', detail: { form: 'workflow' } }); continue }
    // A key of appsettings.json is a configuration key, not a variable (#883); `appsettings.Production.json` defines it for Production.
    if (x.form === 'appsettings') rows.push({ type: 'defines_config', name: x.name, source, site: x.site, origin: 'configuration_adapter', detail: { form: x.form, ...(APPSETTINGS.exec(base(d.path))?.[1] ? { environment: APPSETTINGS.exec(base(d.path))![1]! } : {}) } })
    else rows.push({ type: 'defines_env', name: x.name, source, site: x.site, origin: 'configuration_adapter', detail: { form: x.form } })
  }
  // Hosting resources' environment maps, read from the bytes the snapshot captured (A35's resources).
  const captured = new Map<string, Buffer | undefined>()
  for (const r of db.prepare("select s.signature, s.start_byte, s.end_byte, f.id as file_id, f.path, f.content_hash from symbol s join file f on f.id = s.file_id where s.kind = 'resource' and s.signature like 'resource \"%' and f.content_hash is not null order by f.path, s.start_byte").all() as Array<{ signature: string; start_byte: number; end_byte: number; file_id: string; path: string; content_hash: string }>) {
    if (!hostingType(r.signature.slice('resource "'.length, -1))) continue
    if (!captured.has(r.content_hash)) captured.set(r.content_hash, read(r.content_hash))
    const bytes = captured.get(r.content_hash)
    if (!bytes) continue
    const pre = bytes.subarray(0, r.start_byte).toString('utf8'), block = bytes.subarray(r.start_byte, r.end_byte).toString('utf8')
    const form = r.path.endsWith('.tf') ? 'terraform' : 'pulumi'
    for (const x of sitesOf(r.path, pre + block, blockNames(block).map((n) => ({ ...n, at: n.at + pre.length })))) rows.push({ type: 'defines_env', name: x.name, source: { kind: 'file', id: r.file_id }, site: x.site, origin: 'configuration_adapter', detail: { form } })
  }
  // The host reads `Payments__ApiKey` as the key `Payments:ApiKey`: a variable of that form also defines the key, where the repository has one (#883).
  for (const r of [...rows]) {
    const segments = r.type === 'defines_env' && r.name ? r.name.split('__') : []
    if (segments.length > 1 && segments.every(Boolean)) rows.push({ ...r, type: 'defines_config', name: segments.join(':'), detail: { ...r.detail, environment_variable: r.name! } })
  }
  return { rows, incomplete: [...incomplete].sort() }
}

/** The char ranges of the values a deploy file sets: a Dockerfile ENV or ARG line past its names, a Compose, workflow or Kubernetes value. */
function valueSpans(p: string, text: string): Array<[number, number]> {
  const b = base(p), out: Array<[number, number]> = []
  if (DOCKERFILE.test(b)) {
    const names = new Set(definitions(p, text).flatMap((d) => Array.from({ length: d.name.length }, (_, i) => d.at + i)))
    let offset = 0, cont = false
    for (const line of text.split('\n')) {
      const m = /^(\s*(?:ENV|ARG)\s+)/i.exec(line), from: number = cont ? 0 : m ? m[1]!.length : -1
      if (from >= 0) for (let i = from; i < line.length; i++) if (!names.has(offset + i)) out.push([offset + i, offset + i + 1])
      cont = from >= 0 && /\\\s*$/.test(line)
      offset += line.length + 1
    }
    return out
  }
  if (!/env/.test(text)) return out
  const compose = COMPOSE.test(b), workflow = WORKFLOW.test(p)
  const span = (n: unknown) => { const r = (n as { range?: [number, number, number] | null } | null | undefined)?.range; if (r) out.push([r[0], r[1]]) }
  const walk = (n: unknown, f: (key: string, value: unknown) => void): void => {
    if (isMap(n)) for (const it of n.items) { if (isScalar(it.key)) f(String(it.key.value), it.value); walk(it.value, f) }
    else if (isSeq(n)) for (const it of n.items) walk(it, f)
  }
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length) continue
    const root = doc.contents
    if (compose) walk(root, (k, v) => {
      if (k !== 'environment') return
      if (isMap(v)) for (const it of v.items) span(it.value)
      else if (isSeq(v)) for (const it of v.items) if (isScalar(it) && it.range) { const eq = String(it.value).indexOf('='), q = it.type === Scalar.QUOTE_DOUBLE || it.type === Scalar.QUOTE_SINGLE ? 1 : 0; if (eq >= 0) out.push([it.range[0] + q + eq, it.range[1] - q]) }
    })
    else if (workflow) walk(root, (k, v) => { if (k === 'env' && isMap(v)) for (const it of v.items) span(it.value) })
    else if (isMap(root) && root.has('apiVersion') && root.has('kind')) walk(root, (k, v) => {
      if (k === 'env' && isSeq(v)) for (const it of v.items) if (isMap(it)) span(it.get('value', true))
    })
  }
  return out
}

/** A deploy file as it is captured: every value an environment variable is set to blanked, byte for byte, so no range moves (FR2263). */
export function redactValues(p: string, bytes: Buffer): Buffer {
  if (!envCandidate(p) || !isUtf8(bytes)) return bytes
  const text = bytes.toString('utf8')
  let spans: Array<[number, number]>
  try { spans = valueSpans(p, text) } catch { return bytes }
  if (!spans.length) return bytes
  const hide = new Uint8Array(text.length + 1)
  for (const [a, b] of spans) hide.fill(1, a, b)
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!, code = c.charCodeAt(0)
    if (!hide[i] || c === '\n' || c === '\r') out += c
    else if (code >= 0xd800 && code < 0xdc00) out += '    '
    else if (code < 0xdc00 || code > 0xdfff) out += ' '.repeat(Buffer.byteLength(c))
  }
  return Buffer.from(out)
}

/**
 * Whether a patch that left the environment-variable rows as they were must write them again (#1293): one of `fileIds` holds a resource
 * (a hosting resource's environment map defines variables) or calls a function that reads a variable through a dynamic name (a wrapper,
 * whose calls are reads at their sites).
 */
export function envStale(db: Database.Database, fileIds: string[]): boolean {
  const files = JSON.stringify(fileIds)
  return !!db.prepare(`select 1 from json_each(@files) j cross join symbol s on s.file_id = j.value where s.kind = 'resource'
    union all select 1 from json_each(@files) j cross join evidence e on e.file_id = j.value cross join assertion_evidence ae on ae.evidence_id = e.id
      cross join assertion a on a.id = ae.assertion_id
      where a.type = 'calls' and a.resolution = 'resolved' and a.target_id in (select source_id from assertion where adapter = 'env-vars' and type = 'reads_env' and source_kind = 'symbol' and detail like '%"expression"%')
    limit 1`).get({ files })
}
