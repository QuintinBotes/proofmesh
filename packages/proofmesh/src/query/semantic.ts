// Embedding-ranked concept search (#435): the optional `embeddings` extension ranks symbols by a local model. Search only (FR023): the rows
// carry no relationship. The core holds no model and no heavy dependency; it runs the extension a person installed, as a child process.
import { spawnSync } from 'node:child_process'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import type { Catalog } from '../meshstore/catalog.js'
import type { ConceptSymbol } from './concepts.js'
import { isTestPath, parseRoles, roleTest, rolesSql } from './tests.js'

/** The adapter id the extension is installed under: `proofmesh extension add <packages/proofmesh-embeddings/index.mjs> --adapter embeddings`. */
export const EMBEDDINGS = 'embeddings'
const KINDS = new Set(['function', 'class', 'method', 'interface', 'type_alias', 'variable', 'struct', 'enum', 'property', 'field', 'constructor', 'namespace', 'module'])

export function semanticConcepts(ctx: { dataDir: string; db: Database.Database; catalog: Catalog }, input: { text: string; kinds?: string[]; pathPrefix?: string; includeTests: boolean; rows: number; generated: Set<string> }): ConceptSymbol[] {
  const ext = ctx.catalog.extensions(EMBEDDINGS)[0]
  if (!ext) throw new ProofmeshError('INVALID_ARGUMENT', `mode semantic needs the embeddings extension, which is not installed: proofmesh extension add <path to packages/proofmesh-embeddings/index.mjs> --adapter ${EMBEDDINGS}`)
  ctx.catalog.verifyExtensions(EMBEDDINGS)
  type Row = { id: string; kind: string; name: string; qualified_name: string; start_line: number; signature: string | null; doc: string | null; roles: string | null; path: string }
  const rows = (ctx.db.prepare(`select s.id, s.kind, s.name, s.qualified_name, s.start_line, s.signature, json_extract(s.detail, '$.doc.summary') as doc, ${rolesSql(ctx.db)} as roles, f.path from symbol s join file f on f.id = s.file_id`).all() as Row[])
    .filter((r) => KINDS.has(r.kind) && (!input.kinds || input.kinds.includes(r.kind)) && (!input.pathPrefix || r.path.startsWith(input.pathPrefix)) && !input.generated.has(r.path)
      && (input.includeTests || !(isTestPath(r.path) || roleTest(parseRoles(r.roles)))))
  // What is embedded: the kind, the qualified name, the file, the signature and the first sentence of the doc comment.
  const docs = rows.map((r) => ({ id: r.id, text: `${r.kind} ${r.qualified_name.slice(r.qualified_name.indexOf(':') + 1)} in ${r.path}${r.signature ? ` ${r.signature}` : ''}${r.doc ? ` - ${r.doc}` : ''}` }))
  const run = spawnSync(process.execPath, [ext.path, 'rank'], { input: JSON.stringify({ dataDir: ctx.dataDir, query: input.text, docs, limit: input.rows }), encoding: 'utf8', maxBuffer: 1 << 28, timeout: 30 * 60_000 })
  if (run.status !== 0) throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', `the embeddings extension failed: ${(run.stderr || run.error?.message || 'no output').trim().slice(-400)}`)
  const byId = new Map(rows.map((r) => [r.id, r]))
  return (JSON.parse(run.stdout) as Array<{ id: string; score: number }>).map(({ id, score }) => {
    const r = byId.get(id)!
    return { id, kind: r.kind, name: r.name, qualified_name: r.qualified_name, path: r.path, start_line: r.start_line, score: Math.round(score * 1000) / 1000, terms: [], ranked_by: 'embedding' as const }
  })
}
