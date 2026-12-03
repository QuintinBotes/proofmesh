import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type Database from 'better-sqlite3'
import { ProofmeshError } from '../core/errors.js'
import { Catalog, noSnapshot } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { runTool } from '../query/tools.js'
import { exportEntities } from './entity-export.js'
import { loadExportPolicy } from './export-policy.js'
import { inferredSql } from '../query/basis.js'
import { FACT_EXPORT_VERSION } from '../core/schemas.js'

const USAGE = 'usage: proofmesh export <repository> --format graphml|csv|facts [--snapshot ID] [--path-prefix PATH] --out PATH (graphml and facts: a file; csv: a new directory, not a .csv name) | export <repository> --format entities|utopia [--snapshot ID] [--workspace NAME] [--since EXPORT|SNAPSHOT] [--include-names] --out PATH | export <repository> --query JSON --format mermaid|dot|mermaid-sequence [--max-nodes N] [--direction LR|RL|TD|BT]'
type Row = Record<string, string | number | null>
const nodeFields = ['stable_key', 'entity', 'kind', 'name', 'path', 'line', 'tier', 'external_to_export']
const edgeFields = ['type', 'basis', 'resolution', 'reason', 'path', 'line', 'candidate_keys']
type Metadata = { snapshot: string; commit: string | null }

// Read each assertion once as an edge. A boundary is identified by the assertion that records it.
// Select by either local endpoint so incoming and outgoing crossings survive a path filter.
function scope(db: Database.Database): string {
  // Before format 0.8 several declarations could share a stable key. Preserve both the
  // recorded key and each endpoint's identity in those snapshots.
  const uniqueKeys = db.prepare("select 1 from pragma_index_list('symbol') where name = 'symbol_by_key' and [unique] = 1").get()
  const identity = uniqueKeys ? "entity || ':' || stable_key" : `case when entity = 'symbol' and
    count(*) over (partition by entity, stable_key) > 1 then 'legacy-symbol:' || raw else entity || ':' || stable_key end`
  const hasDetail = db.prepare("select 1 from pragma_table_info('assertion') where name = 'detail'").get()
  return `with records(raw, entity, stable_key, kind, name, path, line, tier) as (
  select s.id, 'symbol', s.stable_key, s.kind, s.name, f.path, s.start_line, json_extract(f.capabilities, '$.tier')
    from symbol s join file f on f.id = s.file_id
  union all select id, 'file', path, 'file', path, path, null, null from file
  union all select id, 'external', id, 'external', module || ':' || name, null, null, null from external_symbol
  union all select id, 'boundary', id, 'boundary', reason, null, null, null from assertion where target_id is null
), endpoints as (
  select *, ${identity} as graph_id from records
), local as (
  select raw from endpoints where path is not null and
    (@prefix = '' or path = @prefix or substr(path, 1, length(@prefix) + 1) = @prefix || '/')
), selected as (
  select a.*${hasDetail ? '' : ', null as detail'} from assertion a where @prefix = '' or a.source_id in local or a.target_id in local
)`
}

function* nodes(db: Database.Database, prefix: string): Generator<Row> {
  yield* db.prepare(`${scope(db)}
    select graph_id as id, stable_key, entity, kind, name, path, line, tier,
      case when path is not null and raw not in local then 'true' else 'false' end as external_to_export
    from endpoints where (entity = 'symbol' and raw in local)
      or raw in (select source_id from selected union select coalesce(target_id, id) from selected)
    order by id`).iterate({ prefix }) as Iterable<Row>
}

function* edges(db: Database.Database, prefix: string): Generator<Row> {
  yield* db.prepare(`${scope(db)}
    select a.id, src.graph_id as source, dst.graph_id as target,
      a.type, case when a.resolution = 'unresolved' then null when ${inferredSql()} then 'inferred' else 'observed' end as basis,
      a.resolution, a.reason, f.path, e.start_line as line,
      (select json_group_array(stable_key order by c.rank, s.stable_key) from assertion_candidate c
        join symbol s on s.id = c.symbol_id where c.assertion_id = a.id) as candidate_keys
    from selected a join endpoints src on src.raw = a.source_id join endpoints dst on dst.raw = coalesce(a.target_id, a.id)
    left join evidence e on e.id = (select ev.id from assertion_evidence ae join evidence ev on ev.id = ae.evidence_id
      join file ef on ef.id = ev.file_id where ae.assertion_id = a.id order by ef.path, ev.start_byte, ev.id limit 1)
    left join file f on f.id = e.file_id order by a.id`).iterate({ prefix }) as Iterable<Row>
}

// One JSON line per assertion with every evidence row and ranked candidate (FR9773 to FR9776); the line a CSV edge keeps is only its first evidence's start.
function* facts(db: Database.Database, prefix: string, meta: Metadata) {
  yield JSON.stringify({ record: 'header', schema_version: FACT_EXPORT_VERSION, ...meta }) + '\n'
  for (const r of db.prepare(`${scope(db)}
    select a.id, a.type, a.origin, a.resolution,
      case when a.resolution = 'unresolved' then null when ${inferredSql()} then 'inferred' else 'observed' end as basis,
      a.reason, a.adapter, a.adapter_version, a.analysis_mode, src.graph_id as source, dst.graph_id as target,
      (select json_group_array(json_object('path', ef.path, 'start_line', ev.start_line, 'end_line', ev.end_line, 'start_byte', ev.start_byte,
          'end_byte', ev.end_byte, 'object_hash', ev.object_hash, 'source_kind', ev.source_kind, 'extractor', ev.extractor,
          'extractor_version', ev.extractor_version, 'analysis_mode', ev.analysis_mode) order by ef.path, ev.start_byte, ev.id)
        from assertion_evidence ae join evidence ev on ev.id = ae.evidence_id join file ef on ef.id = ev.file_id where ae.assertion_id = a.id) as evidence,
      (select json_group_array(json_object('stable_key', s.stable_key, 'rank', c.rank, 'reason', c.reason) order by c.rank, s.stable_key)
        from assertion_candidate c join symbol s on s.id = c.symbol_id where c.assertion_id = a.id) as candidates
    from selected a join endpoints src on src.raw = a.source_id join endpoints dst on dst.raw = coalesce(a.target_id, a.id)
    order by a.id`).iterate({ prefix }) as Iterable<Row>) {
    yield JSON.stringify({ record: 'assertion', ...r, evidence: JSON.parse(String(r.evidence ?? '[]')), candidates: JSON.parse(String(r.candidates ?? '[]')) }) + '\n'
  }
}

function xml(value: string | number): string {
  const text = String(value)
  if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text)) {
    throw new ProofmeshError('INVALID_ARGUMENT', 'a graph field contains a character XML 1.0 cannot represent; use --format csv')
  }
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;')
}

const graphId = (value: Row[string]) => 'n' + Buffer.from(String(value)).toString('base64url')
function data(row: Row, fields: string[], prefix: string): string {
  return fields.filter(k => row[k] != null).map(k => `<data key="${prefix}_${k}">${xml(row[k]!)}</data>`).join('')
}

function* graphml(db: Database.Database, prefix: string, meta: Metadata) {
  yield '<?xml version="1.0" encoding="UTF-8"?>\n<graphml xmlns="http://graphml.graphdrawing.org/xmlns">\n'
  for (const [domain, tag, fields] of [['graph', 'g', ['snapshot', 'commit']], ['node', 'n', nodeFields], ['edge', 'e', edgeFields]] as const) {
    for (const k of fields) {
      const type = k === 'line' ? 'long' : k === 'external_to_export' ? 'boolean' : 'string'
      yield `<key id="${tag}_${k}" for="${domain}" attr.name="${k}" attr.type="${type}"/>\n`
    }
  }
  yield `<graph edgedefault="directed">${data(meta, ['snapshot', 'commit'], 'g')}\n`
  for (const row of nodes(db, prefix)) yield `<node id="${graphId(row.id!)}">${data(row, nodeFields, 'n')}</node>\n`
  for (const row of edges(db, prefix)) yield `<edge id="${graphId(row.id!)}" source="${graphId(row.source!)}" target="${graphId(row.target!)}">${data(row, edgeFields, 'e')}</edge>\n`
  yield '</graph>\n</graphml>\n'
}

function* csv(rows: Iterable<Row>, fields: string[], meta: Metadata) {
  yield [...fields, 'snapshot', 'commit'].join(',') + '\r\n'
  for (const row of rows) {
    yield [...fields.map(k => row[k]), meta.snapshot, meta.commit].map(v => '"' + String(v ?? '').replaceAll('"', '""') + '"').join(',') + '\r\n'
  }
}

const loadCypher = `CREATE CONSTRAINT proofmesh_node_id IF NOT EXISTS
FOR (n:ProofMeshNode) REQUIRE (n.snapshot, n.id) IS UNIQUE;

LOAD CSV WITH HEADERS FROM 'file:///nodes.csv' AS row
CALL (row) {
  MERGE (n:ProofMeshNode {snapshot: row.snapshot, id: row.id})
  SET n += row, n.line = toInteger(row.line), n.external_to_export = toBoolean(row.external_to_export)
} IN TRANSACTIONS OF 1000 ROWS;

LOAD CSV WITH HEADERS FROM 'file:///edges.csv' AS row
CALL (row) {
  MATCH (a:ProofMeshNode {snapshot: row.snapshot, id: row.source})
  MATCH (b:ProofMeshNode {snapshot: row.snapshot, id: row.target})
  MERGE (a)-[r:PROOFMESH {id: row.id}]->(b)
  SET r += row, r.line = toInteger(row.line)
} IN TRANSACTIONS OF 1000 ROWS;
`

async function writeGraph(db: Database.Database, prefix: string, meta: Metadata, format: string, out: string) {
  const stage = fs.mkdtempSync(path.join(path.dirname(path.resolve(out)), '.proofmesh-export-'))
  const write = (name: string, lines: Iterable<string>) => pipeline(Readable.from(lines), fs.createWriteStream(path.join(stage, name), { mode: 0o600 }))
  try {
    if (format === 'graphml' || format === 'facts') {
      await write('graph', format === 'facts' ? facts(db, prefix, meta) : graphml(db, prefix, meta))
      fs.linkSync(path.join(stage, 'graph'), out)
    } else {
      await write('nodes.csv', csv(nodes(db, prefix), ['id', ...nodeFields], meta))
      await write('edges.csv', csv(edges(db, prefix), ['id', 'source', 'target', ...edgeFields], meta))
      fs.writeFileSync(path.join(stage, 'metadata.json'), JSON.stringify(meta) + '\n')
      fs.writeFileSync(path.join(stage, 'load.cypher'), loadCypher)
      // Claim the destination only once all files are ready. Never replace another export on retry.
      fs.mkdirSync(out, { mode: 0o700 })
      const published: string[] = []
      try {
        for (const name of ['nodes.csv', 'edges.csv', 'metadata.json', 'load.cypher']) {
          const dest = path.join(out, name)
          fs.linkSync(path.join(stage, name), dest)
          published.push(dest)
        }
      } catch (error) {
        for (const dest of published) fs.unlinkSync(dest)
        if (!fs.readdirSync(out).length) fs.rmdirSync(out)
        throw error
      }
    }
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
}

export async function runGraphExport(dataDir: string, args: string[], version: string) {
  const [repository, ...rest] = args
  const includeNames = rest.includes('--include-names'), flags = rest.filter((f) => f !== '--include-names')
  const options = new Map<string, string>()
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i]!, value = flags[i + 1]
    if (!['--format', '--out', '--snapshot', '--path-prefix', '--query', '--max-nodes', '--direction', '--workspace', '--since'].includes(flag) || options.has(flag) || !value || value.startsWith('--')) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
    options.set(flag, value)
  }
  const format = options.get('--format'), out = options.get('--out')
  if (options.has('--query')) {
    if (!repository || out || options.has('--path-prefix')) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
    let query: unknown
    try { query = JSON.parse(options.get('--query')!) } catch { throw new ProofmeshError('INVALID_ARGUMENT', '--query must be a JSON object with tool and input') }
    const catalog = Catalog.open(dataDir)
    try {
      const answer = runTool(dataDir, 'export_graph', { repository_id: catalog.repository(repository).id, query, format,
        snapshot_id: options.get('--snapshot'), max_nodes: options.has('--max-nodes') ? Number(options.get('--max-nodes')) : undefined,
        direction: options.get('--direction') })
      process.stdout.write(String(answer.data.diagram))
      return 0
    } finally { catalog.close() }
  }
  if (includeNames && format !== 'entities' && format !== 'utopia') throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
  if (format === 'entities' || format === 'utopia') {
    if (!repository || !out || options.has('--path-prefix') || options.has('--max-nodes') || options.has('--direction')) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
    const catalog = Catalog.open(dataDir)
    try {
      const repo = catalog.repository(repository), id = options.get('--snapshot')
      const snapshot = id ? catalog.snapshot(id) : catalog.currentSnapshot(repo.id)
      if (!snapshot) throw id ? new ProofmeshError('NOT_FOUND', `unknown snapshot ${id}`) : noSnapshot(catalog, repo.id)
      if (snapshot.repository_id !== repo.id) throw new ProofmeshError('INVALID_ARGUMENT', `snapshot ${id} belongs to a different repository`)
      const n = exportEntities(catalog, repo, snapshot, { format, out, version, policy: loadExportPolicy(repo, includeNames), workspace: options.get('--workspace'), since: options.get('--since') })
      console.log(`Exported ${snapshot.id} to ${out}: ${n.upserts} upserted, ${n.removals} removed${n.withheld ? `; ${n.withheld} withheld (counts only; allow names and paths in .proofmesh/export.yaml or with --include-names)` : ''}`)
      return 0
    } finally { catalog.close() }
  }
  if (options.has('--workspace') || options.has('--since')) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
  if (options.has('--max-nodes') || options.has('--direction')) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
  if (!repository || !out || (format !== 'graphml' && format !== 'csv' && format !== 'facts')) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
  if (format === 'csv' && /\.csv$/i.test(out)) throw new ProofmeshError('INVALID_ARGUMENT', `--format csv writes a directory of nodes.csv, edges.csv, metadata.json and load.cypher, and ${out} reads as a single file; pass a directory name, such as --out ${out.replace(/\.csv$/i, '')}`)
  const prefix = (options.get('--path-prefix') ?? '').replace(/\/+$/, '')
  if (options.get('--path-prefix')?.startsWith('/') || prefix.split('/').some(s => s === '..' || s === '.')) throw new ProofmeshError('INVALID_ARGUMENT', '--path-prefix must be a repository-relative path')
  const catalog = Catalog.open(dataDir)
  try {
    const repo = catalog.repository(repository), id = options.get('--snapshot')
    const snapshot = id ? catalog.snapshot(id) : catalog.currentSnapshot(repo.id)
    if (!snapshot) throw id ? new ProofmeshError('NOT_FOUND', `unknown snapshot ${id}`) : noSnapshot(catalog, repo.id)
    if (snapshot.repository_id !== repo.id) throw new ProofmeshError('INVALID_ARGUMENT', `snapshot ${id} belongs to a different repository`)
    const db = openSnapshot(catalog, snapshot)
    try {
      const git = db.prepare("select value from meta where key = 'git'").pluck().get() as string | undefined
      await writeGraph(db, prefix, { snapshot: snapshot.id, commit: JSON.parse(git ?? '{}').commit ?? null }, format, out)
    } finally { db.close() }
    console.log(`Exported ${snapshot.id} to ${out}`)
    return 0
  } finally { catalog.close() }
}
