import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

// #659: the schema-facts follow-ups of #609, on fixtures/schema-followups: Rails migrations and schema.rb, a Prisma schema compared with its
// migrations, SQLAlchemy and Django columns, CREATE TYPE and sequences. The expectations are hand-written from the fixture files.
type Schema = {
  order: string
  columns: Array<{ name: string; type: string; nullable: boolean | null; primary_key?: true }>
  indexes: Array<{ name: string; columns: string[]; unique: boolean }>
  foreign_keys: Array<{ columns: string[]; ref_table: string; ref_columns: string[] }>
  timeline: Array<{ n: number; op: string; path: string; line: number; source: string; version?: string; column?: string; name?: string; findings?: Array<{ rule: string; level: string }> }>
  orm: Array<{ qualified_name: string; compared: boolean; entity_only: Array<{ member: string }>; table_only: Array<{ column: string }> }>
}
type Finding = { rule: string; level: string; path: string; line: number }

describe('FR6200 to FR6208 schema facts follow-ups (#659, fixtures/schema-followups)', () => {
  let dataDir: string, repoId: string
  beforeAll(async () => {
    ;({ dataDir, repoId } = await indexedDataDir(fixtureRepo('schema-followups')))
  }, 240000)
  const schemaOf = (table: string) => {
    const env = tool(dataDir, 'get_table_reach', { table })
    expect(check('tools/get_table_reach.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    return (env.data as unknown as { tables: Array<{ schema?: Schema }> }).tables[0]!.schema!
  }
  const file = (p: string) => p.split('/').at(-1)!
  const findings = () => (tool(dataDir, 'get_findings', { repository_id: repoId }).data as unknown as { findings: Finding[] }).findings

  it('FR6200 a Rails migration is read from its up (else change) method: tables, columns, references with their key and index, timestamps and the implicit id, in timestamp order', () => {
    const s = schemaOf('widgets')
    expect(s.order).toBe('by_version')
    expect(s.columns.map((c) => [c.name, c.type, c.nullable])).toEqual([
      ['id', 'bigint', false], ['title', 'text', false], ['weight', 'integer', false], ['owner_id', 'bigint', false], ['created_at', 'timestamp', false], ['updated_at', 'timestamp', false],
      ['sku', 'character varying', false], ['region', 'character varying', false], ['batch_id', 'bigint', true],
    ])
    expect(s.foreign_keys.map((k) => [k.columns, k.ref_table])).toEqual([[['owner_id'], 'owners']])
    expect(s.indexes.map((i) => [i.name, i.unique])).toEqual([['index_widgets_on_owner_id', true], ['index_widgets_on_weight', false], ['index_widgets_on_name', false], ['index_widgets_on_weight_again', false]])
    expect(s.timeline.map((t) => [file(t.path).slice(0, 14), t.line, t.op, t.column ?? t.name ?? null, t.source])).toEqual([
      ['20240101000000', 3, 'create_table', null, 'rails'], ['20240101000000', 3, 'add_column', 'id', 'rails'], ['20240101000000', 4, 'add_column', 'name', 'rails'], ['20240101000000', 5, 'add_column', 'weight', 'rails'],
      ['20240101000000', 6, 'add_column', 'legacy', 'rails'], ['20240101000000', 7, 'add_column', 'owner_id', 'rails'], ['20240101000000', 7, 'add_foreign_key', null, 'rails'], ['20240101000000', 7, 'create_index', 'index_widgets_on_owner_id', 'rails'],
      ['20240101000000', 8, 'add_column', 'created_at', 'rails'], ['20240101000000', 8, 'add_column', 'updated_at', 'rails'], ['20240101000000', 9, 'create_index', 'index_widgets_on_weight', 'rails'], ['20240101000000', 11, 'create_index', 'index_widgets_on_name', 'rails'],
      ['20240201000000', 3, 'create_index', 'index_widgets_on_weight_again', 'rails'], ['20240201000000', 4, 'add_column', 'sku', 'rails'], ['20240201000000', 5, 'add_column', 'region', 'rails'], ['20240201000000', 6, 'alter_column', 'weight', 'rails'],
      ['20240201000000', 7, 'alter_column', 'name', 'rails'], ['20240201000000', 8, 'rename_column', 'name', 'rails'], ['20240201000000', 9, 'drop_column', 'legacy', 'rails'], ['20240201000000', 10, 'backfill', null, 'rails'],
      ['20240301000000', 5, 'create_index', 'index_widgets_on_owner_id', 'rails'], ['20240301000000', 8, 'add_column', 'batch_id', 'rails'],
    ])
  })

  it('FR6201 a Rails migration is judged by the safety rules: the same change as SQL is flagged, a concurrent index, a default, a new table and a migration outside the DDL transaction are not, and down is not read', () => {
    const rails = findings().filter((f) => f.path.startsWith('rails/'))
    expect(rails.map((f) => [file(f.path).slice(0, 14), f.line, f.rule, f.level])).toEqual([
      ['20240201000000', 3, 'non_concurrent_index', 'note'], ['20240201000000', 4, 'add_not_null', 'warning'], ['20240201000000', 6, 'add_not_null', 'warning'], ['20240201000000', 7, 'type_change', 'warning'],
      ['20240201000000', 8, 'rename_column', 'warning'], ['20240201000000', 9, 'drop_column', 'warning'], ['20240201000000', 10, 'backfill_in_ddl_transaction', 'note'],
    ])
    // The new table's own index and not-null columns, the column with a default, the concurrent index, and the UPDATE of a migration that disables the DDL transaction are no hazard.
    expect(rails.some((f) => /create_widgets|index_widgets_owner/.test(f.path))).toBe(false)
    // down removes `sku`, which up adds: only one change to it is on the timeline.
    expect(schemaOf('widgets').timeline.filter((t) => t.column === 'sku').map((t) => t.op)).toEqual(['add_column'])
  })

  it('FR6202 db/schema.rb is the baseline: its tables, columns, keys and indexes come first, `id: false` has no key, and its foreign key defaults to the singular column', () => {
    const gadgets = schemaOf('gadgets')
    expect(gadgets.columns.map((c) => [c.name, c.type, c.nullable])).toEqual([['id', 'bigint', false], ['label', 'character varying', false], ['owner_id', 'integer', true], ['created_at', 'timestamp', false]])
    expect(gadgets.indexes.map((i) => [i.name, i.columns, i.unique])).toEqual([['index_gadgets_on_label', ['label'], true]])
    expect(gadgets.foreign_keys.map((k) => [k.columns, k.ref_table, k.ref_columns])).toEqual([[['owner_id'], 'owners', ['id']]])
    expect(gadgets.timeline.every((t) => file(t.path) === 'schema.rb' && t.source === 'rails' && t.version === undefined)).toBe(true)
    expect(schemaOf('tags').columns.map((c) => c.name)).toEqual(['name'])
  })

  it('FR6203 FR6204 a Prisma model is compared with the migrated table: @map names the column, a relation and a model list are navigations, an enum field is a column', () => {
    const customer = schemaOf('customer').orm
    expect(customer.map((o) => [o.qualified_name, o.compared, o.entity_only.map((m) => m.member), o.table_only.map((c) => c.column)])).toEqual([['prisma/prisma/schema:Customer', true, ['nickname'], ['locale']]])
    const order = schemaOf('orders').orm
    expect(order.map((o) => [o.qualified_name, o.compared, o.entity_only, o.table_only])).toEqual([['prisma/prisma/schema:Order', true, [], []]])
    // The migrations the schema has drifted from are judged too: NOT NULL without a default, a dropped column and a plain index.
    expect(findings().filter((f) => f.path.startsWith('prisma/')).map((f) => [f.line, f.rule])).toEqual([[1, 'add_not_null'], [2, 'drop_column'], [3, 'non_concurrent_index']])
  })

  it('FR6205 SQLAlchemy and Django model columns are compared with the table: Column and mapped_column names, db_column, a foreign key as <name>_id; relationships, many-to-many and properties are not columns', () => {
    const gizmo = schemaOf('gizmos').orm
    expect(gizmo.map((o) => [o.qualified_name, o.compared, o.entity_only.map((m) => m.member), o.table_only.map((c) => c.column)])).toEqual([['py/models:Gizmo', true, ['colour'], ['weight']]])
    const part = schemaOf('parts').orm
    // Django's implicit id has no line to cite, so it is listed as a column with no member.
    expect(part.map((o) => [o.qualified_name, o.compared, o.entity_only.map((m) => m.member), o.table_only.map((c) => c.column)])).toEqual([['shop/models:Part', true, [], ['id', 'extra']]])
  })

  it('FR6206 FR6208 CREATE TYPE, CREATE DOMAIN and sequences are symbols with file and line, an enum with its values and a sequence with the column that owns it, and no table timeline folds them', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select s.kind, s.qualified_name, s.signature, s.start_line as line from symbol s join file f on f.id = s.file_id where f.path = 'db/types.sql' and s.kind in ('enum', 'type_alias', 'variable') order by s.start_byte").all()
      expect(rows).toEqual([
        { kind: 'enum', qualified_name: 'mood', signature: "enum type (happy, sad, it's complicated)", line: 1 },
        { kind: 'type_alias', qualified_name: 'public.address', signature: 'composite type', line: 2 },
        { kind: 'type_alias', qualified_name: 'postcode', signature: 'domain type', line: 3 },
        { kind: 'variable', qualified_name: 'invoice_no', signature: 'sequence owned by invoices.number', line: 4 },
        { kind: 'variable', qualified_name: 'public.batch_seq', signature: 'sequence', line: 5 },
      ])
      // Every change is a relationship; a drop names no symbol, and neither a type nor a sequence is a table.
      const changes = db.prepare("select json_extract(detail, '$.op') as op, json_extract(detail, '$.constraint') as name from assertion where type = 'references' and json_extract(detail, '$.rule') = 'migration_object' order by site_byte").all()
      expect(changes).toEqual([
        { op: 'create_type', name: 'mood' }, { op: 'create_type', name: 'public.address' }, { op: 'create_type', name: 'postcode' }, { op: 'create_sequence', name: 'invoice_no' },
        { op: 'create_sequence', name: 'public.batch_seq' }, { op: 'drop_type', name: 'old_mood' }, { op: 'drop_sequence', name: 'legacy_seq' },
      ])
    })
    expect(schemaOf('invoices').timeline.map((t) => t.op)).toEqual(['create_table', 'add_column', 'add_column', 'add_column'])
  })
})
