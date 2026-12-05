import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import Database from 'better-sqlite3'
import { sha256File } from '../src/core/hash.js'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { openSnapshot } from '../src/meshstore/snapshot.js'
import { check, FACT_EXPORT_VERSION } from '../src/core/schemas.js'
import { cli, indexedRepo, tmpDir, withSnapshot } from './helpers.js'

const root = tmpDir('pm-graph-exports-')
let index: Awaited<ReturnType<typeof indexedRepo>>
const file = (name: string) => path.join(root, name)
function run(format: string, name: string, ...flags: string[]) {
  return cli(['--data-dir', index.dataDir, 'export', index.repoId, '--format', format, '--out', file(name), ...flags])
}

// Use independent CSV and XML parsers. Map encoded GraphML identities back to the keys in the graph.
const read = (dir: string, graph: string) => JSON.parse(execFileSync('python3', ['-c', `
import base64, csv, json, sys, xml.etree.ElementTree as ET
from pathlib import Path
root = Path(sys.argv[1])
def rows(name):
    with (root / name).open(encoding="utf8", newline="") as f: return list(csv.DictReader(f))
nodes, edges = rows("nodes.csv"), rows("edges.csv")
xml = ET.parse(sys.argv[2])
ns = {"g":"http://graphml.graphdrawing.org/xmlns"}
keys = {k.attrib["id"]: k.attrib["attr.name"] for k in xml.findall("g:key",ns)}
def data(el): return {keys[d.attrib["key"]]: d.text or "" for d in el.findall("g:data", ns)}
graph = xml.find("g:graph", ns)
ids = {}
xnodes = {}
for n in graph.findall("g:node",ns):
    d = data(n)
    encoded = n.attrib["id"][1:]
    key = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode()
    ids[n.attrib["id"]] = key
    xnodes[key] = d
assert len(xnodes) == len(ids) == len(nodes)
for n in nodes:
    assert xnodes[n["id"]] == {k:v for k,v in n.items() if k not in ("id","commit","snapshot") and v}
xedges = []
for e in graph.findall("g:edge",ns):
    xedges.append(dict(source=ids[e.attrib["source"]], target=ids[e.attrib["target"]], **data(e)))
def normalized(seq):
    return sorted(json.dumps(row, sort_keys=True) for row in seq)
assert normalized(xedges) == normalized([{k:v for k,v in e.items() if k not in ("id","commit","snapshot") and v} for e in edges])
print(json.dumps(dict(nodes=nodes, edges=edges, meta=data(graph))))
`, dir, graph], { encoding: 'utf8' })) as { nodes: Record<string, string>[]; edges: Record<string, string>[]; meta: { snapshot: string; commit?: string } }

describe('FR2103 FR2104 snapshot graph exports', () => {
  beforeAll(async () => {
    index = await indexedRepo({
      'src/api/entry.ts': 'import { target } from "../shared/lib"\nexport function entry(dynamic: any) { target(); dynamic.unknown() }',
      'src/shared/lib.ts': 'export function target() { return "MUST_STAY_IN_SOURCE" }',
      'src/api-extra/unused.ts': 'export const unrelated = 1',
      'src/api/odd,&"<>.ts': 'export function standalone() {}',
    })
  })

  it('FR2103 the parsed graphs preserve each symbol and assertion, its site, basis, and unresolved boundary', () => {
    expect(run('graphml', 'all.graphml').status).toBe(0)
    expect(run('csv', 'all').status).toBe(0)
    const graph = read(file('all'), file('all.graphml'))
    const [symbols, assertions] = withSnapshot(index.dataDir, db => ['symbol', 'assertion'].map(table => db.prepare('select count(*) from ' + table).pluck().get()))
    expect(graph.nodes.filter(n => n.entity === 'symbol')).toHaveLength(Number(symbols))
    expect(graph.edges).toHaveLength(Number(assertions))
    expect(graph.nodes.find(n => n.name === 'standalone')).toMatchObject({ path: 'src/api/odd,&"<>.ts', line: '1' })
    expect(graph.edges.some(e => e.type === 'calls' && e.path === 'src/api/entry.ts' && e.line === '2' && e.basis === 'observed')).toBe(true)
    const boundary = graph.edges.find(e => e.resolution === 'unresolved')!
    expect(graph.nodes.find(n => n.id === boundary.target)).toMatchObject({ entity: 'boundary', name: boundary.reason })
    expect(JSON.stringify(graph)).not.toContain('MUST_STAY_IN_SOURCE')
  })

  it('FR2103 a prefix includes complete path components, marks crossing endpoints, and preserves isolated declarations', () => {
    for (const [format, dest] of [['csv', 'prefix'], ['graphml', 'prefix.graphml']]) expect(run(format!, dest!, '--path-prefix', 'src/api/').status).toBe(0)
    const graph = read(file('prefix'), file('prefix.graphml'))
    expect(graph.nodes.find(n => n.name === 'target')).toMatchObject({ external_to_export: 'true' })
    expect(graph.nodes.find(n => n.name === 'standalone')).toMatchObject({ external_to_export: 'false' })
    expect(graph.nodes.find(n => n.name === 'unrelated')).toBeUndefined()
  })

  it('FR2103 older snapshots preserve both declarations of a shared key and tolerate the original assertion schema', () => {
    const dir = file('legacy-data')
    fs.cpSync(index.dataDir, dir, { recursive: true })
    const sealed = path.join(dir, 'snapshots', index.snapshotId + '.db')
    fs.chmodSync(sealed, 0o600)
    const db = new Database(sealed)
    db.exec("drop index symbol_by_key; drop index assertion_unresolved_by_callee; drop index if exists assertion_overload_declaration; drop index if exists assertion_overload_use; alter table assertion drop column detail; update symbol set stable_key = 'shared' where name in ('entry', 'target')")
    db.close()
    const catalog = new Database(path.join(dir, 'catalog.db'))
    catalog.prepare('update snapshot set store_digest = ? where id = ?').run(sha256File(sealed), index.snapshotId)
    catalog.close()
    for (const [format, dest] of [['csv', 'legacy'], ['graphml', 'legacy.graphml']] as const) {
      expect(cli(['--data-dir', dir, 'export', index.repoId, '--format', format, '--out', file(dest)]).status).toBe(0)
    }
    const graph = read(file('legacy'), file('legacy.graphml'))
    const matches = graph.nodes.filter(n => n.stable_key === 'shared')
    expect(matches.map(n => n.name).sort()).toEqual(['entry', 'target'])
    expect(graph.edges).toContainEqual(expect.objectContaining({ type: 'calls', source: matches.find(n => n.name === 'entry')!.id, target: matches.find(n => n.name === 'target')!.id }))
  })

  it('FR2104 a pinned snapshot gives byte-identical files, and an occupied destination or another repository snapshot is refused', () => {
    for (const dest of ['one', 'two']) {
      expect(run('graphml', dest + '.graphml', '--snapshot', index.snapshotId).status).toBe(0)
      expect(run('csv', dest, '--snapshot', index.snapshotId).status).toBe(0)
    }
    expect(fs.readFileSync(file('one.graphml'))).toEqual(fs.readFileSync(file('two.graphml')))
    for (const name of ['nodes.csv', 'edges.csv', 'metadata.json', 'load.cypher']) expect(fs.readFileSync(file('one/' + name))).toEqual(fs.readFileSync(file('two/' + name)))
    expect(JSON.parse(fs.readFileSync(file('one/metadata.json'), 'utf8')).snapshot).toBe(index.snapshotId)
    expect(run('csv', 'one').status).not.toBe(0)
    expect(run('graphml', 'one.graphml').status).not.toBe(0)
    const catalog = Catalog.open(index.dataDir)
    const other = catalog.addRepository(tmpDir()).id
    catalog.close()
    const wrong = cli(['--data-dir', index.dataDir, 'export', other, '--format', 'csv', '--snapshot', index.snapshotId, '--out', file('wrong')])
    expect(wrong.stderr).toContain('different repository')
    expect(fs.existsSync(file('wrong'))).toBe(false)
  })

  it('FR9773 FR9774 FR9775 FR9776 the facts export gives every assertion its origin, resolution, basis, every evidence row with its ranges, hash and extractor, and its candidates, in a form the schema checks', () => {
    expect(run('facts', 'facts.jsonl', '--snapshot', index.snapshotId).status).toBe(0)
    expect(run('facts', 'facts2.jsonl', '--snapshot', index.snapshotId).status).toBe(0)
    expect(fs.readFileSync(file('facts.jsonl'))).toEqual(fs.readFileSync(file('facts2.jsonl')))
    const lines = fs.readFileSync(file('facts.jsonl'), 'utf8').trimEnd().split('\n').map(l => JSON.parse(l))
    const [header, ...rows] = lines
    expect(header).toEqual({ record: 'header', schema_version: FACT_EXPORT_VERSION, snapshot: index.snapshotId, commit: header.commit })
    for (const l of lines) expect(check('fact-export/0.1.schema.json', l), JSON.stringify(l)).toBeUndefined()
    // The snapshot by id: an earlier test registered a second repository, and withSnapshot takes whichever the catalog lists first.
    const catalog = Catalog.open(index.dataDir)
    const db = openSnapshot(catalog, catalog.snapshot(index.snapshotId)!)
    const [assertions, evidence] = ['assertion', 'assertion_evidence'].map(t => Number(db.prepare('select count(*) from ' + t).pluck().get()))
    db.close()
    catalog.close()
    expect(rows).toHaveLength(assertions!)
    expect(rows.reduce((n, r) => n + r.evidence.length, 0)).toBe(evidence)
    const call = rows.find(r => r.type === 'calls' && r.resolution === 'resolved' && r.evidence[0]?.path === 'src/api/entry.ts')!
    expect(call).toMatchObject({ origin: expect.any(String), basis: 'observed', adapter: expect.any(String), evidence: [expect.objectContaining({ start_line: 2, end_line: 2, source_kind: 'call_site', extractor: expect.any(String), extractor_version: expect.any(String), analysis_mode: 'no_execution' })] })
    const text = fs.readFileSync(path.join(index.repo, call.evidence[0].path))
    expect(sha256File(path.join(index.repo, call.evidence[0].path))).toBe(call.evidence[0].object_hash)
    expect(text.subarray(call.evidence[0].start_byte, call.evidence[0].end_byte).toString()).toMatch(/target/)
    expect(rows.find(r => r.resolution === 'unresolved')).toMatchObject({ basis: null, reason: expect.any(String), candidates: [] })
    expect(JSON.stringify(lines)).not.toContain('MUST_STAY_IN_SOURCE')
  })

  it('FR9792 --format csv refuses an --out that ends in .csv, names a directory instead, and creates nothing', () => {
    const r = run('csv', 'out.csv')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('pass a directory name')
    expect(r.stderr).toContain('out')
    expect(fs.existsSync(file('out.csv'))).toBe(false)
    expect(cli(['--help']).stdout).toContain('csv: a new directory')
  })
})
