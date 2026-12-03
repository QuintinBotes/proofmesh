// OpenAPI 3 and Swagger 2 documents (FR253, FR254): the endpoints they declare, one per path and verb, read from captured text and never
// fetched or resolved ($ref is not followed). JSON arrives as a tree from the build adapter's reader; YAML is read by the `yaml` package
// in YAML 1.2 (FR7300): anchors, aliases, merge keys, block scalars, flow collections and multi-document streams all parse.
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, type Node } from 'yaml'
import { ParseError } from './jvm.js'

/** A node of a parsed document with where it sits; the shape the JSON reader of build.ts produces too. */
export type DocNode = { kind: 'object' | 'array' | 'string' | 'other'; start: number; end: number; value?: string; members?: Array<{ key: string; start: number; value: DocNode }>; items?: DocNode[] }
export type OpenApiEndpoint = { name: string; operationId?: string; start: number; end: number }

/** How deep a document may nest before it is refused: real descriptions stay far under it, and the readers recurse. */
export const MAX_DEPTH = 200
/** The document is valid YAML that the reader declines to read, which is not a parse error: a file is never called invalid for it (#941). */
export class NestingLimit extends ParseError {}

/**
 * The first document of a YAML 1.2 stream as a tree. The `yaml` package reads the text in its failsafe schema, so every scalar stays the text
 * as written (`3.0` is not a float, `on` not a boolean) and aliases are never expanded: an alias, a tagged value, a block scalar and an empty
 * value are kind `other`, a merge key `<<` is an ordinary member. A document with a YAML error is refused, as are duplicate keys.
 */
export function parseYaml(text: string): DocNode {
  const docs = parseAllDocuments(text, { schema: 'failsafe', prettyErrors: false, strict: true, uniqueKeys: false, merge: false })
  const docList = Array.isArray(docs) ? docs : [docs]
  // The package's 1024-character limit on an implicit key counts the whitespace and comments before the key, so a blanked block scalar (FR2263) or a long comment block trips it on valid YAML (FR9120): only a key that is itself over the limit is refused.
  for (const d of docList) { const e = d.errors.find((x) => x.code !== 'KEY_OVER_1024_CHARS' || x.pos[1] - x.pos[0] > 1024); if (e) throw new ParseError(e.message.split('\n')[0]!, e.pos[0]) }
  const doc = docList.find((d) => d.contents) ?? docList[0]
  if (!doc?.contents) return { kind: 'other', start: 0, end: 1 }
  let depth = 0
  const convert = (n: unknown, fallback: number): DocNode => {
    if (isMap(n) || isSeq(n)) {
      if (++depth > MAX_DEPTH) throw new NestingLimit(`nesting is deeper than ${MAX_DEPTH} levels`, n.range![0])
      try {
        const [start, , end] = n.range!
        if (isSeq(n)) return { kind: 'array', start, end, items: n.items.map((i) => convert(i, start)) }
        const seen = new Set<string>()
        return { kind: 'object', start, end, members: n.items.map((p) => {
          const k = p.key as Node | null, [ks, ke] = k?.range ?? [start, start], key = isScalar(k) ? String(k.value ?? '') : text.slice(ks, ke)
          // A set, not a scan of the members so far: the check is linear in the keys.
          if (seen.has(key)) throw new ParseError(`duplicate key ${JSON.stringify(key)}`, ks)
          seen.add(key)
          return { key, start: ks, value: convert(p.value, ke) }
        }) }
      } finally { depth-- }
    }
    if ((isScalar(n) || isAlias(n)) && n.range) {
      const [start, end] = n.range
      if (isAlias(n) && !n.resolve(doc)) throw new ParseError(`undefined alias *${n.source}`, start)
      if (isAlias(n) || n.tag || n.type?.startsWith('BLOCK') || start === end) return { kind: 'other', start, end: Math.max(end, start + 1) }
      return { kind: 'string', start, end, value: String(n.value) }
    }
    return { kind: 'other', start: fallback, end: fallback + 1 }
  }
  return convert(doc.contents, 0)
}

const VERBS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])
const member = (n: DocNode | undefined, key: string) => (n?.kind === 'object' ? n.members!.find((m) => m.key === key) : undefined)
/** The path component of a server URL or `basePath`, without a trailing slash: `https://example.com/v1/` is `/v1`, a bare host is empty. */
const basePathOf = (url: string) => (/^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(url)?.[1] ?? (url.startsWith('/') ? url : '')).replace(/[?#].*$/, '').replace(/\/+$/, '')

/** Keys whose members are names the author chose (a schema property called `example`), so only their values are read as OpenAPI. */
const NAME_MAPS = new Set(['properties', 'patternProperties', 'definitions', 'schemas', 'responses', 'parameters', 'headers', 'paths', 'requestBodies', 'securitySchemes', 'links', 'callbacks', 'content', 'encoding', 'variables', 'mapping', 'pathItems'])

/**
 * Every `$ref` whose value is not a same-document fragment (`#/...`): a remote URL or a relative file, which are recorded and never followed (FR9800).
 * An `example`, an `examples` array and the `value` of an Example Object are data, so a `$ref` string inside them is not a reference (a Reference Object
 * that is an `examples` member is).
 */
export function externalRefs(root: DocNode): Array<{ ref: string; start: number; end: number }> {
  const out: Array<{ ref: string; start: number; end: number }> = []
  const add = (m: { key: string; start: number; value: DocNode }) => { if (m.key === '$ref' && m.value.kind === 'string' && !m.value.value!.startsWith('#')) out.push({ ref: m.value.value!, start: m.start, end: m.value.end }); return m.key === '$ref' }
  const walk = (n: DocNode, names = false) => {
    if (n.kind === 'array') n.items!.forEach((i) => walk(i))
    else if (n.kind === 'object') for (const m of n.members!) {
      if (names) walk(m.value)
      else if (add(m)) continue
      else if (m.key === 'example') continue
      else if (m.key === 'examples') { if (m.value.kind === 'object') for (const e of m.value.members!) if (e.value.kind === 'object') e.value.members!.forEach(add) }
      else walk(m.value, NAME_MAPS.has(m.key))
    }
  }
  walk(root)
  return out
}

/**
 * The endpoints a parsed document declares, or undefined when it is no OpenAPI or Swagger document (a JSON or YAML file that merely has such a name).
 * The path of each is joined to the document's base path (Swagger `basePath`, the path of an OpenAPI server URL; one endpoint per distinct base when
 * the servers differ), written as the C# and Python rules write theirs: verb, then the path without outer slashes.
 */
export function openApiEndpoints(root: DocNode): { endpoints: OpenApiEndpoint[]; skipped: number } | undefined {
  const version = member(root, 'openapi') ?? member(root, 'swagger')
  if (!version || version.value.kind !== 'string' || !/^[23]\./.test(version.value.value ?? '')) return undefined
  const servers = member(root, 'servers')?.value, bp = member(root, 'basePath')?.value
  const bases = [...new Set([...(bp?.kind === 'string' ? [basePathOf(bp.value!)] : []), ...(servers?.kind === 'array' ? servers.items!.flatMap((s) => { const u = member(s, 'url')?.value; return u?.kind === 'string' ? [basePathOf(u.value!)] : [] }) : [])])]
  const paths = member(root, 'paths')?.value
  const endpoints: OpenApiEndpoint[] = []
  let skipped = 0
  if (paths?.kind !== 'object') return { endpoints, skipped }
  for (const p of paths.members!) {
    if (p.key.startsWith('x-')) continue
    // A path item that is a $ref lives in another document, which is not followed.
    if (p.value.kind !== 'object' || member(p.value, '$ref')) skipped++
    if (p.value.kind !== 'object') continue
    for (const v of p.value.members!) {
      if (!VERBS.has(v.key)) continue
      const id = member(v.value, 'operationId')?.value
      for (const base of bases.length ? bases : ['']) {
        const joined = `${base}/${p.key}`.replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
        endpoints.push({ name: `${v.key.toUpperCase()} ${joined || '/'}`, ...(id?.kind === 'string' && id.value ? { operationId: id.value } : {}), start: v.start, end: Math.max(v.value.end, v.start + 1) })
      }
    }
  }
  return { endpoints, skipped }
}
