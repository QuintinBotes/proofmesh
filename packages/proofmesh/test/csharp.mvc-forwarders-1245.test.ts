import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

// #1245 and #1242: a controller renders the view a base-controller forwarder passes to View, PartialView or ViewComponent, and views placed
// through constant ViewLocationFormats are searched. The expected answers are written by hand from the files of fixtures/cs-mvc-forwarders
// (see its PROVENANCE.md). FR11946 is the traceability entry and changelog line.
type Rel = { type: string; resolution: string; reason: string | null; detail: Record<string, string> | null; other: { qualified_name?: string }; site: { path: string; start_line: number } }
const INVOICES = 'Shop.Web/Controllers/InvoicesController.cs'

let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-mvc-forwarders'))) }, 240000)

const relations = (input: Record<string, unknown>) => (tool(d, 'get_relationships', { types: ['renders'], ...input }).data as unknown as { relationships: Rel[] }).relationships
const viewClass = (path: string) => withSnapshot(d, (db) => (db.prepare("select s.name from symbol s join file f on f.id = s.file_id where f.path = ? and s.kind = 'class'").get(path) as { name: string }).name)
const inbound = (path: string) => relations({ subject_id: { name: viewClass(path), path }, direction: 'in' }).map((r) => `${r.other.qualified_name} ${r.site.path}:${r.site.start_line}`)
const open = (name: string, path: string) => relations({ subject_id: { name, path }, direction: 'out' }).map((r) => [r.resolution, r.reason, r.detail?.why])

describe('FR11940 a call to a base controller method that forwards a view name to View, PartialView or ViewComponent renders the view the name finds', () => {
  it.each([
    ['Shop.Web/Views/Invoices/Print.cshtml', `Shop.Web.Controllers.InvoicesController.Print ${INVOICES}:7`],
    ['Shop.Web/Views/Invoices/Receipt.cshtml', `Shop.Web.Controllers.InvoicesController.Paid ${INVOICES}:9`],
    ['Shop.Web/Views/Shared/_Label.cshtml', `Shop.Web.Controllers.InvoicesController.Label ${INVOICES}:11`],
  ])('%s is rendered by the action that calls the forwarder', (view, row) => {
    expect(inbound(view)).toEqual([row])
  })

  it('a forwarder itself, which is no controller action, renders nothing of its own', () => {
    expect(open('Receipt', 'Shop.Web/Controllers/AcmeWebController.cs')).toEqual([])
    expect(open('View', 'Shop.Web/Controllers/AcmeWebController.cs')).toEqual([])
  })
})

describe('FR11941 a forwarder call whose view name is not a constant, or finds no view, stays an unresolved render on the action', () => {
  it('leaves Dynamic and Gone unresolved with their reasons, and Other (a helper that forwards nothing) with none', () => {
    expect(open('Dynamic', INVOICES)).toEqual([['unresolved', 'outside_capability', 'the view name is not a compile-time constant']])
    expect(open('Gone', INVOICES)).toEqual([['unresolved', 'unknown_name', 'no view is found at Views/Invoices/Missing.cshtml, Views/Shared/Missing.cshtml, Views/Admin/Pages/Invoices/Missing.cshtml']])
    expect(open('Other', INVOICES)).toEqual([])
  })
})

describe('FR11942 a constant format added to ViewLocationFormats or AreaViewLocationFormats is searched after the defaults', () => {
  it('links List to the view the Configure<RazorViewEngineOptions> format places', () => {
    expect(inbound('Shop.Web/Views/Admin/Pages/Refunds/List.cshtml')).toEqual(['Shop.Web.Controllers.RefundsController.List Shop.Web/Controllers/RefundsController.cs:7'])
  })

  it('links an area controller to the view its AddRazorOptions area format places', () => {
    expect(inbound('Shop.Cleared/Zones/Back/Stock/Index.cshtml')).toEqual(['Shop.Cleared.Controllers.StockController.Index Shop.Cleared/Controllers/OrdersController.cs:15'])
  })
})

describe('FR11943 a Clear of ViewLocationFormats drops the default folders from the search', () => {
  it('finds the configured Pages folder, and no longer names Views/ when a view is missing', () => {
    expect(inbound('Shop.Cleared/Pages/Orders/List.cshtml')).toEqual(['Shop.Cleared.Controllers.OrdersController.List Shop.Cleared/Controllers/OrdersController.cs:7'])
    expect(open('Old', 'Shop.Cleared/Controllers/OrdersController.cs')).toEqual([['unresolved', 'unknown_name', 'no view is found at Pages/Orders/Old.cshtml']])
  })
})
