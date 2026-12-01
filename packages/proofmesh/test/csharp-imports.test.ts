import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { cli, tmpDir, withSnapshot } from './helpers.js'

// FR6600 to FR6602: with the C# adapter switched off, a `using` and a type a file names bind to the files that declare them, so the
// importers of a file and the modules a call crosses are right without a build.
const FILES: Record<string, string> = {
  'Geo/Circle.cs': 'namespace Geo.Shapes;\n\npublic class Circle { public void Draw() { } }\n',
  'Geo/Helper.cs': 'namespace Geo;\n\npublic class Helper { }\n',
  'Other/Tool.cs': 'namespace Other;\n\npublic class Tool { }\n',
  // A using alone, naming a namespace: the file never writes the type.
  'App/Uses.cs': 'using Geo.Shapes;\nusing System;\nusing Missing.Namespace;\n\nnamespace App;\n\npublic class Uses { }\n',
  // No using: a namespace nested in Geo.Shapes sees its types.
  'App/Inner.cs': 'namespace Geo.Shapes.Inner;\n\npublic class Ring { private Circle c; }\n',
  // A name written with its namespace, and a type that exists in no file of the repository.
  'App/Qualified.cs': 'namespace App;\n\npublic class Q { void M() { var c = new Geo.Shapes.Circle(); var x = new Unknown(); } }\n',
  // With Geo in scope, a type's name in a comment, a string or after a dot is still no use of it.
  'App/Quiet.cs': 'using Geo;\n\nnamespace App;\n\n// Circle Helper\npublic class Quiet { string s = "Helper"; void M(dynamic x) { x.Helper(); } }\n',
  // A using static and an alias name a type.
  'App/Alias.cs': 'using static Other.Tool;\nusing H = Geo.Helper;\n\nnamespace App;\n\npublic class Alias { }\n',
}
type Row = { path: string; line: number; resolution: string; detail: Record<string, string>; candidates: string[] }
let imports: Row[] = []

/** Every import the syntax tier wrote, with the file and line it is at and the candidates it names as `name@file`. */
function importRows(db: Database.Database): Row[] {
  const found = db.prepare("select id, resolution, detail from assertion where origin = 'syntax' and type = 'imports'").all() as Array<{ id: string; resolution: string; detail: string | null }>
  return found.map((r) => {
    const ev = db.prepare('select e.start_line as line, f.path as path from assertion_evidence ae join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where ae.assertion_id = ? order by e.start_byte limit 1').get(r.id) as { line: number; path: string }
    const candidates = db.prepare("select s.qualified_name || '@' || f.path as n from assertion_candidate c join symbol s on s.id = c.symbol_id join file f on f.id = s.file_id where c.assertion_id = ? order by c.rank").all(r.id) as Array<{ n: string }>
    return { path: ev.path, line: ev.line, resolution: r.resolution, detail: r.detail ? JSON.parse(r.detail) : {}, candidates: candidates.map((c) => c.n) }
  })
}

beforeAll(() => {
  const repo = tmpDir('pm-cs-imports-'), d = tmpDir()
  for (const [file, text] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }
  const env = { PROOFMESH_CS_ADAPTER: '/nonexistent/Proofmesh.Adapter.CSharp.dll' }
  for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args], env); expect(r.status, r.stderr).toBe(0) }
  withSnapshot(d, (db) => { imports = importRows(db) })
}, 240000)

const files = (r: Row) => r.candidates.map((c) => c.split('@')[1]).sort()
const of = (file: string) => imports.filter((r) => r.path === file)

describe('FR6600 a using binds to the files that declare the namespace or type it names', () => {
  it('FR6600 `using Geo.Shapes;` imports the files of Geo.Shapes and of the namespace it starts with (as the benchmark truth counts), through the rule cs_using', () => {
    const row = of('App/Uses.cs').find((r) => r.detail.module === 'Geo.Shapes')!
    expect(row).toMatchObject({ resolution: 'ambiguous', detail: { rule: 'cs_using' } })
    expect(files(row)).toEqual(['Geo/Circle.cs', 'Geo/Helper.cs'])
  })

  it('FR6600 a namespace the repository does not declare stays as the adapter wrote it, and a using static or an alias names the one type', () => {
    for (const module of ['System', 'Missing.Namespace']) expect(of('App/Uses.cs').find((r) => r.detail.module === module)).toMatchObject({ resolution: 'unresolved' })
    expect(of('App/Alias.cs').find((r) => r.detail.module === 'Other.Tool')).toMatchObject({ resolution: 'candidate', detail: { rule: 'cs_using' }, candidates: ['Other.Tool@Other/Tool.cs'] })
    expect(of('App/Alias.cs').find((r) => r.detail.module === 'Geo.Helper')).toMatchObject({ resolution: 'candidate' })
    expect(files(of('App/Alias.cs').find((r) => r.detail.module === 'Geo.Helper')!)).toEqual(['Geo/Helper.cs'])
  })
})

describe('FR6601 a type a file names is a use of the file that declares it, with or without a using', () => {
  it('FR6601 a type of an enclosing namespace needs no using, and a name written with its namespace is the same use', () => {
    expect(of('App/Inner.cs')).toMatchObject([{ resolution: 'candidate', detail: { rule: 'cs_type_use' }, candidates: ['Geo.Shapes.Circle@Geo/Circle.cs'] }])
    expect(of('App/Qualified.cs')).toMatchObject([{ resolution: 'candidate', detail: { rule: 'cs_type_use' }, candidates: ['Geo.Shapes.Circle@Geo/Circle.cs'], line: 3 }])
  })

  it('FR6601 a name in a comment or a string, after a dot, or of no type of the repository is no use', () => {
    expect(of('App/Quiet.cs').map((r) => r.detail.rule)).toEqual(['cs_using'])
    expect(imports.filter((r) => r.detail.rule === 'cs_type_use').map((r) => `${r.path}:${r.candidates}`).sort()).toEqual(['App/Inner.cs:Geo.Shapes.Circle@Geo/Circle.cs', 'App/Qualified.cs:Geo.Shapes.Circle@Geo/Circle.cs'])
  })
})
