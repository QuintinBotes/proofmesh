// Raw DDL in EF Core migrations (#659). The C# adapter cannot call the SQL reader of the syntax adapter, so for each `migrationBuilder.Sql("...")` whose
// string is a compile-time constant it emits one unresolved `references` of rule `migration_raw_sql` that carries the SQL text (`detail.sql`) and the
// migration's order (`version`, `revision`). This pass runs the SQL DDL reader over that text and replaces the row with the facts a SQL migration file
// gives: the tables, columns and indexes it declares and one change per statement on the migration's timeline (`source` ef, so it orders with the builder's
// own calls), each cited at its place in the string. A statement the reader does not know is skipped, as in a SQL file; a call whose string is not a
// constant arrives without `sql` and stays unresolved, counted as the other unresolved sites are.
import type { AnalyzeResponse } from '../core/generated.js'
import { ranger, schemaFacts, sqlOps } from '../../../../adapters/syntax/src/schema.js'

type Rel = AnalyzeResponse['relationships'][number]
type Range = Rel['site']['range']

/** Bump when this pass changes what it writes: it is part of a snapshot's identity, so an older snapshot is never reused. */
export const RAW_DDL_VERSION = '1'

export function expandRawDdl(r: AnalyzeResponse): AnalyzeResponse {
  if (!r.relationships.some((x) => x.detail?.rule === 'migration_raw_sql' && x.detail.sql !== undefined)) return r
  const symbols = [...r.symbols], relationships: Rel[] = []
  // The tables the adapter's own rules declared (a CreateTable, a mapped entity), and those raw DDL creates: DDL that names one is an edge to it, as a builder call is.
  const declared = new Map<string, string>()
  for (const s of r.symbols) if (s.kind === 'table') declared.set(s.qualified_name.toLowerCase(), s.local_id)
  for (const rel of r.relationships) {
    const sql = rel.detail?.rule === 'migration_raw_sql' ? rel.detail.sql : undefined
    if (sql === undefined) { relationships.push(rel); continue }
    const file = rel.site.path, site = rel.site.range, offset = Number(rel.detail!.offset ?? 0)
    const ops = sqlOps(sql), within = ranger(sql)
    // A string that sits in the literal unchanged is cited where each statement is. One with an escape does not, so each statement is cited from a byte of the
    // literal that is its own (the statement's offset, bounded), which keeps the rows of one string apart on the lines of the call.
    const range = ([a, b]: [number, number]): Range => {
      const at = within([a, b])
      if (offset > 0) return { start_byte: site.start_byte + offset + at.start_byte, end_byte: site.start_byte + offset + at.end_byte, start_line: site.start_line + at.start_line - 1, end_line: site.start_line + at.end_line - 1 }
      const start = site.start_byte + Math.min(a, Math.max(0, site.end_byte - site.start_byte - 1))
      return { start_byte: start, end_byte: Math.max(site.end_byte, start + 1), start_line: site.start_line, end_line: site.end_line }
    }
    const prefix = `fw#raw_ddl#${file}#${site.start_byte}`
    // A table the string creates and nothing declared yet is declared here, once for the run.
    for (const op of ops) if ((op.op === 'create_table' || op.op === 'create_view') && !declared.has(op.table.toLowerCase())) {
      const id = `${prefix}#table#${op.table}`
      declared.set(op.table.toLowerCase(), id)
      symbols.push({ local_id: id, path: file, kind: 'table', name: op.table.split('.').at(-1)!, qualified_name: op.table, range: range(op.at), signature: null })
    }
    const facts = schemaFacts(ops, {
      file, source: 'ef', range, origin: 'framework_adapter', ...(rel.detail!.version ? { version: rel.detail!.version } : {}), ...(rel.detail!.revision ? { revision: rel.detail!.revision } : {}),
      tableOf: (t) => declared.get(t.toLowerCase()), localId: (kind, name) => `${prefix}#${kind}#${name}`,
    })
    symbols.push(...(facts.symbols as unknown as AnalyzeResponse['symbols']))
    relationships.push(...(facts.relationships as unknown as Rel[]))
  }
  return { ...r, symbols, relationships }
}
