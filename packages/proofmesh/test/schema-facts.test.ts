import { beforeAll, describe, expect, it } from 'vitest'
import { expectedFor, fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

// #609: schema facts from DDL and migrations, on fixtures/schema-facts: plain DDL, Flyway, Alembic and EF Core migrations that name the same tables
// the ORM mappings and the query observations name.
const EXPECTED = expectedFor('schema-facts')
type Schema = {
  kind: string; dropped?: true; order: string
  columns: Array<{ name: string; type: string; nullable: boolean | null; primary_key?: true }>
  primary_key?: { columns: string[] }
  indexes: Array<{ name: string; columns: string[]; unique: boolean }>
  foreign_keys: Array<{ name: string | null; columns: string[]; ref_table: string; ref_columns: string[] }>
  triggers: Array<{ name: string; timing: string }>
  timeline: Array<{ n: number; op: string; path: string; line: number; column?: string; name?: string }>
  orm: Array<{ qualified_name: string; compared: boolean; entity_only: Array<{ member: string }>; table_only: Array<{ column: string }> }>
}

describe('#609 schema facts from DDL and migrations (FR3607)', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedDataDir(fixtureRepo('schema-facts')))
  }, 240000)
  const reach = (table: string) => tool(dataDir, 'get_table_reach', { table }) as unknown as { data: { tables: Array<{ qualified_name: string; path: string; entities: Array<{ qualified_name: string }>; schema?: Schema }> }; limitations: string[] }
  const schemaOf = (table: string) => reach(table).data.tables[0]!.schema!

  it('FR3600 tables, columns, indexes, keys and triggers are symbols with file:line, from SQL, Alembic and EF Core migrations', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select s.kind, s.qualified_name, s.signature, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind = 'table' or s.signature like 'column %' or s.signature like '%index (%' or s.signature like 'primary key (%' or s.signature like 'foreign key (%' or s.signature like 'trigger %' order by f.path, s.start_byte, s.qualified_name").all()
      expect(rows).toEqual(EXPECTED.symbols)
    })
  })

  it('FR3601 a table is one entity whichever file declares it: DDL, a migration and the ORM mapping answer to one name', () => {
    const invoices = reach('Invoices').data.tables
    expect(invoices).toHaveLength(1)
    expect(invoices[0]!.entities.map((e) => e.qualified_name)).toEqual(['Billing.Invoice'])
    // The Flyway script that alters Invoices adds to the table the EF migration creates and the entity maps to.
    expect(invoices[0]!.schema!.timeline.map((e) => e.path.split('/').at(-1))).toContain('V4__invoice_memo.sql')
  })

  for (const [table, e] of Object.entries(EXPECTED.tables as Record<string, any>)) {
    it(`FR3602 FR3604 ${table} is folded from its migrations in order: columns, keys, indexes, triggers and the timeline`, () => {
      const s = schemaOf(table)
      expect({
        kind: s.kind, order: s.order, ...(s.dropped ? { dropped: true } : {}),
        columns: s.columns.map((c) => [c.name, c.type, c.nullable, !!c.primary_key]),
        primary_key: s.primary_key?.columns ?? null,
        indexes: s.indexes.map((i) => [i.name, i.columns, i.unique]),
        foreign_keys: s.foreign_keys.map((k) => [k.name, k.columns, k.ref_table, k.ref_columns]),
        triggers: s.triggers.map((t) => [t.name, t.timing]),
        timeline: s.timeline.map((t) => [t.op, t.path, t.line, t.column ?? t.name ?? null]),
        orm: s.orm.map((o) => ({ entity: o.qualified_name, compared: o.compared, entity_only: o.entity_only.map((m) => m.member), table_only: o.table_only.map((c) => c.column) })),
      }).toEqual(e)
      expect(s.timeline.map((t) => t.n)).toEqual(s.timeline.map((_, i) => i + 1))
    })
  }

  it('FR3603 Flyway V10 follows V2, an Alembic revision follows its parent whatever the file names sort to, and a repeatable script comes last', () => {
    const orders = schemaOf('orders').timeline.map((t) => t.path.split('/').at(-1)!.split('__')[0])
    expect([...new Set(orders)]).toEqual(['V1', 'V2', 'V3', 'V10'])
    expect([...new Set(schemaOf('shipments').timeline.map((t) => t.path.split('/').at(-1)))]).toEqual(['1a2b_create_shipments.py', 'aaa_add_tracking.py'])
  })

  it('FR3603 a table the last change drops says so, and one declared only by a view is a view', () => {
    expect(schemaOf('legacy.scratch_a').dropped).toBe(true)
    expect(schemaOf('legacy.scratch_a').columns).toEqual([])
    expect(schemaOf('order_summary').kind).toBe('view')
  })

  it('FR3605 the mapped entity is compared with the migrated columns: members with no column and columns with no member are listed', () => {
    const invoice = schemaOf('Invoices').orm
    expect(invoice).toHaveLength(1)
    expect(invoice[0]!.compared).toBe(true)
    // Customer is a navigation to a mapped entity, so it is not a missing column.
    expect(invoice[0]!.entity_only.map((m) => m.member)).toEqual(['Notes'])
    expect(invoice[0]!.table_only.map((c) => c.column)).toEqual(['Memo', 'DueDate'])
    // Customers matches its entity: the Invoices collection is a navigation too.
    expect(schemaOf('Customers').orm.map((o) => [o.qualified_name, o.entity_only, o.table_only])).toEqual([['Billing.Customer', [], []]])
  })

  it('FR3604 a table only an ORM mapping declares has no schema section, and a schema answer says it is read from files, not the database', () => {
    const warehouses = reach('Warehouses')
    expect(warehouses.data.tables[0]!.schema).toBeUndefined()
    expect(reach('orders').limitations.join('\n')).toMatch(/without running them[\s\S]*can differ from the live database/)
  })

  it('FR3606 a call or statement the readers cannot read as a literal change is skipped, not guessed', () => {
    // The Alembic revision ends with an op.execute of a text() construct and a drop_column of a variable.
    const tracking = schemaOf('shipments').timeline.filter((t) => t.path.endsWith('aaa_add_tracking.py'))
    expect(tracking.map((t) => t.op)).toEqual(['add_column', 'alter_column', 'drop_index'])
    // The body of a trigger and of a procedure is no change to any table.
    expect(schemaOf('legacy.audit_log').timeline.filter((t) => t.line >= 15).map((t) => t.op)).toEqual(['create_trigger'])
  })
})
