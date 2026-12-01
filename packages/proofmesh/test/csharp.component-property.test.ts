import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool } from './helpers.js'

// FR3232: FR3230 and FR3231 are traced to this file in policy/traceability.json.
type Row = { direction: string; resolution: string; basis: string; detail: Record<string, string> | null; other: { qualified_name?: string } }
const COMPONENTS = 'src/Acme.Core/Components.cs'

describe('FR3230 C# call through a component property of a receiver that has no type (fixtures/cs-component-property, #641)', () => {
  let d: string
  beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-component-property'))) }, 240000)
  const callers = (name: string, path = COMPONENTS) =>
    (tool(d, 'get_relationships', { subject_id: { name, path }, types: ['calls'], direction: 'in' }).data as { relationships: Row[] }).relationships
      .map((r) => [r.other.qualified_name, r.resolution, r.basis]).sort()

  it('finds the caller whose `context` is a lambda parameter of an unknown delegate as inferred, and those whose context the compiler types as observed', () => {
    expect(callers('InvoiceComponent.Delete')).toEqual([['Acme.Api.InvoicesController.RemoveFrom', 'resolved', 'observed']])
    expect(callers('InvoiceComponent.Add')).toEqual([['Acme.Api.InvoicesController.Create', 'resolved', 'inferred'], ['Acme.Api.InvoicesController.Run', 'resolved', 'observed'], ['Acme.Api.InvoicesController.Typed', 'resolved', 'observed']])
  })

  it('says on the inferred row why it is inferred, and on no other', () => {
    const rows = (tool(d, 'get_relationships', { subject_id: { name: 'InvoiceComponent.Add', path: COMPONENTS }, types: ['calls'], direction: 'in' }).data as { relationships: Row[] }).relationships
    expect(rows.map((r) => [r.other.qualified_name, r.detail?.inferred ?? null]).sort()).toEqual([
      ['Acme.Api.InvoicesController.Create', "the receiver of Invoices does not bind; its type is taken from the repository's only property of that name"],
      ['Acme.Api.InvoicesController.Run', null],
      ['Acme.Api.InvoicesController.Typed', null],
    ])
  })

  it('does not give a call through Invoices to the Add of another component, whose property has another name', () => {
    expect(callers('ArchiveComponent.Add')).toEqual([])
  })

  it('puts the endpoints that call the component in the reach of the table the component touches', () => {
    const r = tool(d, 'get_table_reach', { table: 'Invoices' }).data as { tables: Array<{ reach: Array<{ kind: string; qualified_name: string }> }> }
    expect(r.tables[0]!.reach.filter((x) => x.kind === 'endpoint').map((x) => x.qualified_name).sort()).toEqual(['POST api/Invoices/create', 'POST api/Invoices/remove', 'POST api/Invoices/run', 'POST api/Invoices/typed'])
  })
})

describe('FR3231 get_relationships names a C# member as Type.Member (fixtures/cs-component-property, #642)', () => {
  let d: string
  beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-component-property'))) }, 240000)
  const ask = (name: string, path: string) => () => tool(d, 'get_relationships', { subject_id: { name, path }, types: ['calls'], direction: 'in' })
  const subject = (name: string, path: string) => (tool(d, 'get_relationships', { subject_id: { name, path }, types: ['calls'], direction: 'in' }).data as unknown as { relationships: Row[] }).relationships.length

  it('resolves Type.Member, a namespace-qualified name and the full name to the member the bare name reaches', () => {
    for (const name of ['InvoiceComponent.Delete', 'Core.InvoiceComponent.Delete', 'Acme.Core.InvoiceComponent.Delete']) expect(subject(name, COMPONENTS)).toBe(1)
  })

  it('resolves a member of a type inside a nested namespace and of a nested type', () => {
    expect(subject('Statement.Line.Render', 'src/Acme.Core/Billing.cs')).toBe(0)
    expect(subject('Line.Render', 'src/Acme.Core/Billing.cs')).toBe(0)
  })

  it('lists the overloads of Type.Member, as it does for the bare name, and does not take a prefix of a name for the name', () => {
    expect(ask('Ledger.Post', 'src/Acme.Core/Billing.cs')).toThrow(/Ledger.Post names 2 symbols/)
    expect(ask('edger.Post', 'src/Acme.Core/Billing.cs')).toThrow(/no symbol named edger.Post/)
    expect(ask('ArchiveComponent.Delete', COMPONENTS)).toThrow(/no symbol named ArchiveComponent.Delete/)
  })
})
