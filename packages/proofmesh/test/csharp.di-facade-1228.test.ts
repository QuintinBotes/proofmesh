import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool } from './helpers.js'

// #1228: registrations made through a generic facade of the repository are followed into its body. The expected answers are written by
// hand from the files of fixtures/cs-di-facade (see its PROVENANCE.md). FR11845 is the traceability entry and changelog line.
type Rel = { type: string; resolution: string; detail: Record<string, string> | null; other: { qualified_name?: string }; site: { path: string; start_line: number } }
const CLIENTS = 'Shop.Api/Clients.cs'
const PROGRAM = 'Shop.Api/Program.cs'

let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-di-facade'))) }, 240000)

const relations = (name: string, types: string[], direction: 'in' | 'out') =>
  (tool(d, 'get_relationships', { subject_id: { name, path: CLIENTS }, types, direction }).data as unknown as { relationships: Rel[] }).relationships
    .map((r) => `${r.other.qualified_name} ${r.site.path}:${r.site.start_line} ${r.detail?.rule ?? ''} ${r.detail?.lifetime ?? ''} ${r.detail?.wrapper ?? ''}`.trim())

describe("FR11843 a call to a generic facade whose body registers its own type parameters registers the call's type arguments, with the inner lifetime", () => {
  it.each([
    ['IPriceClient', `Shop.Api.PriceClient ${PROGRAM}:5 AddScoped Scoped Shop.Api.AppServices.Register`],
    ['ITaxClient', `Shop.Api.TaxClient ${PROGRAM}:7 AddScoped Scoped Shop.Api.AppServices.Pair`],
    ['IStockClient', `Shop.Api.StockClient ${PROGRAM}:8 AddTransient Transient Shop.Api.ServiceFacade.AddClient`],
  ])('%s is registered_as by its implementation at the facade call', (service, row) => {
    expect(relations(service, ['registered_as'], 'in')).toEqual([row])
  })

  it('a one-parameter facade registers the class as itself', () => {
    expect(relations('Clock', ['registered_as'], 'in')).toEqual([`Shop.Api.Clock ${PROGRAM}:6 AddSingleton Singleton Shop.Api.AppServices.Singleton`])
  })
})

describe('FR11844 a service registered through a facade is injected into a constructor the container builds', () => {
  it('Checkout injects every service the facades register', () => {
    expect(relations('Checkout', ['injects'], 'out').map((r) => r.split(' ')[0]).sort()).toEqual(['Shop.Api.Clock', 'Shop.Api.IPriceClient', 'Shop.Api.IStockClient', 'Shop.Api.ITaxClient'])
  })
})
