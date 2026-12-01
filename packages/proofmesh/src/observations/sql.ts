// Statement fingerprints (#583, FR2190): a SQL text with its literals and parameters replaced, so the same query from OTLP spans, pg_stat_statements
// and a slow-query log has one identity. Tables and columns are read by pattern, not parsed.
import { sha256 } from '../core/hash.js'

const TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$\$[\s\S]*?\$\$|\$\d+|\b\d+(?:\.\d+)?\b|\s+|[A-Za-z_][\w$]*|[\s\S]/g

/** Lower-cased text with comments removed, literals and `$n` as `?`, a list of `?` as one, a plain quoted name unquoted, and whitespace collapsed. */
export function normalise(sql: string): string {
  const text = sql.replace(TOKEN, (t) => {
    if (t[0] === "'" || t[0] === '$' || /^\d/.test(t)) return '?'
    if (t[0] === '"') return /^"[A-Za-z_]\w*"$/.test(t) ? t.slice(1, -1).toLowerCase() : t
    if (t.startsWith('--') || t.startsWith('/*') || /^\s/.test(t)) return ' '
    return t.toLowerCase()
  })
  return text.replace(/\s+/g, ' ').replace(/ ?([=,;]) ?/g, '$1').replace(/ ?\( ?/g, '(').replace(/ \)/g, ')').replace(/\?(?:,\?)+/g, '?').replace(/;$/, '').trim()
}
export const fingerprint = (normalised: string): string => 'q_' + sha256(normalised).slice(0, 16)

const KEYWORDS = new Set('select from where and or not in is null as on join inner left right outer full cross natural using group by order having limit offset distinct union all insert into values update set delete returning with case when then else end like ilike between exists asc desc true false any some for only default conflict do nothing count sum avg min max coalesce cast over partition lateral'.split(' '))
export type Shape = { op: string; tables: string[]; columns: string[]; selected: string[] | null }

/** The statement kind, the tables named after from, join, update or into, the column names mentioned, and those in the select list (null for `*`, a function or a non-select). shortcut: a comma join, a CTE name and a computed select item are not understood; extend with a real parser if they matter. */
export function shape(normalised: string): Shape {
  const op = /^\(?(\w+)/.exec(normalised)?.[1] ?? ''
  const tables = [...new Set([...normalised.matchAll(/\b(?:from|join|update|into)\s+(?:only\s+)?((?:[a-z_]\w*\.)*[a-z_]\w*)/g)].map((m) => m[1]!.split('.').pop()!).filter((t) => !KEYWORDS.has(t)))].sort()
  const columnsOf = (text: string) => {
    const words = [...text.matchAll(/[a-z_][\w$]*|[.(]/g)].map((m) => m[0])
    const out = new Set<string>()
    words.forEach((w, i) => {
      const next = words[i + 1], prev = words[i - 1]
      if (w === '.' || w === '(' || KEYWORDS.has(w) || next === '(' || next === '.' || prev === 'as' || tables.includes(w) || (prev && tables.includes(prev))) return
      out.add(w)
    })
    return [...out].sort()
  }
  const list = /^select (?:distinct )?(.*?) from /.exec(normalised)?.[1]
  return { op, tables, columns: columnsOf(normalised), selected: !list || list.includes('*') ? null : columnsOf(list) }
}

const COMMENTER = new Set(['controller', 'action', 'route', 'framework', 'application', 'db_driver'])
const PAIR = /([^=,\s]+)='((?:[^'\\]|\\.)*)'/g
const decode = (s: string) => { try { return decodeURIComponent(s.replace(/\\'/g, "'")) } catch { return s } }

/** The tags of a trailing sqlcommenter comment, `key='value',...` in a block comment (#608); an ordinary comment gives none. Only keys that name code are kept: traceparent and other per-request values would split one query into many. */
export function sqlcommenter(sql: string): Record<string, string> {
  const body = /\/\*((?:[^*]|\*(?!\/))*)\*\/\s*;?\s*$/.exec(sql)?.[1]
  if (!body) return {}
  const pairs = [...body.matchAll(PAIR)]
  if (!pairs.length || body.replace(PAIR, '').replace(/[,\s]/g, '')) return {}
  return Object.fromEntries(pairs.flatMap((m) => (COMMENTER.has(decode(m[1]!)) ? [[decode(m[1]!), decode(m[2]!).slice(0, 200)]] : [])))
}

/** The code site a sqlcommenter comment names: `controller#action`, else its route. */
export const commentSite = (tags: Record<string, string>): string | null => (tags.controller && tags.action ? `${tags.controller}#${tags.action}` : tags.route ?? null)

/** True when the text was cut off: it ends in an ellipsis, or a quote, comment or parenthesis is still open. A cut statement names fewer tables and columns than the query uses. */
export function truncated(sql: string): boolean {
  if (/(?:\.\.\.|…)\s*$/.test(sql) || /\/\*(?![\s\S]*\*\/)/.test(sql)) return true
  let depth = 0
  for (const [t] of sql.matchAll(TOKEN)) {
    if (t === "'" || t === '"') return true
    depth += t === '(' ? 1 : t === ')' ? -1 : 0
  }
  return depth > 0
}
