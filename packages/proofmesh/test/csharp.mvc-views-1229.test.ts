import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

// #1229: a controller renders the .cshtml view its View or PartialView call names, by the MVC folder convention. The expected answers are
// written by hand from the files of fixtures/cs-mvc-views (see its PROVENANCE.md). FR11845 is the traceability entry and changelog line.
type Rel = { type: string; resolution: string; reason: string | null; detail: Record<string, string> | null; other: { qualified_name?: string }; site: { path: string; start_line: number } }
const CART = 'Shop.Web/Controllers/CartController.cs'
const REPORTS = 'Shop.Web/Areas/Admin/Controllers/ReportsController.cs'

let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-mvc-views'))) }, 240000)

const relations = (input: Record<string, unknown>) => (tool(d, 'get_relationships', { types: ['renders'], ...input }).data as unknown as { relationships: Rel[] }).relationships
/** The class a view's file generates, by its name. */
const viewClass = (path: string) => withSnapshot(d, (db) => (db.prepare("select s.name from symbol s join file f on f.id = s.file_id where f.path = ? and s.kind = 'class'").get(path) as { name: string }).name)
const inbound = (path: string) => relations({ subject_id: { name: viewClass(path), path }, direction: 'in' }).map((r) => `${r.other.qualified_name} ${r.site.path}:${r.site.start_line} ${r.detail?.inferred ? 'inferred' : ''}`)

describe('FR11840 a controller renders the view its View or PartialView call finds by the MVC folder convention, as an inferred link', () => {
  it.each([
    ['Shop.Web/Views/Cart/Detail.cshtml', `Shop.Web.Controllers.CartController.Detail ${CART}:7`],
    ['Shop.Web/Views/Cart/Summary.cshtml', `Shop.Web.Controllers.CartController.Summary ${CART}:9`],
    ['Shop.Web/Views/Cart/List.cshtml', `Shop.Web.Controllers.CartController.ListAsync ${CART}:14`],
    ['Shop.Web/Views/Shared/_Line.cshtml', `Shop.Web.Controllers.CartController.Line ${CART}:17`],
    ['Shop.Web/Views/Legacy/Old.cshtml', `Shop.Web.Controllers.CartController.Legacy ${CART}:19`],
    ['Shop.Web/Areas/Admin/Views/Reports/Index.cshtml', `Shop.Web.Areas.Admin.Controllers.ReportsController.Index ${REPORTS}:8`],
    ['Shop.Web/Views/Shared/_Chart.cshtml', `Shop.Web.Areas.Admin.Controllers.ReportsController.Chart ${REPORTS}:10`],
  ])('%s is rendered by its action', (view, row) => {
    expect(inbound(view)).toEqual([`${row} inferred`])
  })
})

describe('FR11841 a view name that finds no view, or is not a constant, stays an unresolved render on the action, with the folders it searched', () => {
  it('leaves Gone and Dynamic unresolved with their reasons', () => {
    const open = (name: string) => relations({ subject_id: { name, path: CART }, direction: 'out' }).map((r) => [r.resolution, r.reason, r.detail?.why])
    expect(open('Gone')).toEqual([['unresolved', 'unknown_name', 'no view is found at Views/Cart/Missing.cshtml, Views/Shared/Missing.cshtml']])
    expect(open('Dynamic')).toEqual([['unresolved', 'outside_capability', 'the view name is not a compile-time constant']])
  })
})

describe('FR11842 analyze_impact on a .cshtml view returns the controller that renders it, through an inferred import of the view by its file', () => {
  it('names CartController.cs for Views/Cart/Detail.cshtml, inferred, at the View call', () => {
    const data = tool(d, 'analyze_impact', { paths: ['Shop.Web/Views/Cart/Detail.cshtml'] }).data as unknown as { dependents: Array<{ path: string; line: number; basis: string; relationship: string }> }
    expect(data.dependents.map((r) => [r.path, r.line, r.basis, r.relationship])).toEqual([[CART, 7, 'inferred', 'imports']])
  })
})
