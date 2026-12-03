import fs from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { cli, evidenceSlice, fixtureRepo, indexedDataDir, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

// #881: C# in .razor and .cshtml files, read without the Razor source generator. The expected answers are written by hand from the files of
// fixtures/cs-razor (see its PROVENANCE.md). FR9640 to FR9651 are traced to this file in policy/traceability.json, and FR9652 is the traceability entry and changelog line.
type Rel = { type: string; resolution: string; reason: string | null; detail: Record<string, string> | null; other: { qualified_name?: string }; site: { path: string; start_line: number }; evidence_ids: string[]; via?: { qualified_name: string } }
const SERVICES = 'Shop.Web/Services/Orders.cs'
const LIST = 'Shop.Web/Pages/OrderList.razor'
const ROW = 'Shop.Web/Components/OrderRow.razor'
const INDEX = 'Shop.Web/Pages/Index.cshtml'
const MODEL = 'Shop.Web/Pages/Index.cshtml.cs'

let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-razor'))) }, 240000)

const relations = (name: string, path: string, types: string[], direction: 'in' | 'out' = 'in') =>
  (tool(d, 'get_relationships', { subject_id: { name, path }, types, direction }).data as unknown as { relationships: Rel[] }).relationships
/** Who is on the other end of each row, and where the row is cited: `Owner path:line`. */
const seen = (rels: Rel[]) => rels.map((r) => `${r.other.qualified_name} ${r.site.path}:${r.site.start_line}`).sort()

describe('FR9640 .razor and .cshtml files are read by the C# adapter as the C# they hold (fixtures/cs-razor)', () => {
  it('the census counts them as Razor under precise:csharp, every file indexed', () => {
    const rows = tool(d, 'workspace_status').data.languages as Array<{ language: string; files: number; tier: string; dispositions: Record<string, number> }>
    const razor = rows.find((r) => r.language === 'Razor')!
    expect([razor.files, razor.tier, razor.dispositions.indexed, razor.dispositions.failed]).toEqual([7, 'precise:csharp', 7, 0])
    expect(rows.find((r) => r.language === 'C#')!.tier).toBe('precise:csharp')
  })

  it('the files carry no C# grammar reading when the adapter is missing: they are unsupported with the reason, and add no symbol', () => {
    const repo = fixtureRepo('cs-razor')
    const dir = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) expect(cli(['--data-dir', dir, ...args], { PROOFMESH_CS_ADAPTER: '/nonexistent/Proofmesh.Adapter.CSharp.dll' }).status).toBe(0)
    withSnapshot(dir, (db) => {
      expect(db.prepare("select count(*) as n from symbol s join file f on f.id = s.file_id where f.path like '%.razor' or f.path like '%.cshtml'").get()).toEqual({ n: 0 })
    })
  }, 240000)
})

describe('FR9641 a component is a class named for its file, and its members are symbols in it', () => {
  it('cites the class over the whole file, an @inject as a property at its directive and @code members at their lines', () => {
    withSnapshot(d, (db) => {
      const symbols = db.prepare("select s.qualified_name as name, s.kind, s.start_line as start, s.end_line as end from symbol s join file f on f.id = s.file_id where f.path = ? and s.kind not in ('module', 'endpoint') order by s.start_line, s.qualified_name").all(LIST)
      expect(symbols).toEqual([
        { name: 'Shop.Web.Pages.OrderList', kind: 'class', start: 1, end: 27 },
        { name: 'Shop.Web.Pages.OrderList.Orders', kind: 'property', start: 2, end: 2 },
        { name: 'Shop.Web.Pages.OrderList.items', kind: 'field', start: 20, end: 20 },
        { name: 'Shop.Web.Pages.OrderList.OnInitializedAsync', kind: 'method', start: 22, end: 22 },
        { name: 'Shop.Web.Pages.OrderList.Reload', kind: 'method', start: 24, end: 24 },
        { name: 'Shop.Web.Pages.OrderList.TotalText', kind: 'method', start: 26, end: 26 },
      ])
    })
  })

  it('names a Razor Page for its path, and a component in the namespace of its folders', () => {
    withSnapshot(d, (db) => {
      const classes = db.prepare("select f.path, s.qualified_name as name from symbol s join file f on f.id = s.file_id where s.kind = 'class' and (f.path like '%.razor' or f.path like '%.cshtml') order by f.path").all()
      expect(classes).toEqual([
        { path: 'Shop.Web/Components/Banner.razor', name: 'Shop.Web.Components.Banner' },
        { path: 'Shop.Web/Components/OrderRow.razor', name: 'Shop.Web.Components.OrderRow' },
        { path: 'Shop.Web/Pages/Broken.razor', name: 'Shop.Web.Pages.Broken' },
        { path: INDEX, name: 'Shop.Web.Pages.Pages_Index' },
        { path: 'Shop.Web/Pages/Missing.razor', name: 'Shop.Web.Pages.Missing' },
        { path: LIST, name: 'Shop.Web.Pages.OrderList' },
      ])
    })
  })
})

describe('FR9642 a call or reference in @code or in markup is a fact cited at its line in the .razor or .cshtml file', () => {
  it('lists the components and the page that call GetAsync, through the interface the service is registered as', () => {
    const callers = relations('OrderService.GetAsync', SERVICES, ['calls'])
    expect(seen(callers)).toEqual([`Shop.Web.Pages.IndexModel.OnGetAsync ${MODEL}:10`, `Shop.Web.Pages.OrderList.OnInitializedAsync ${LIST}:22`, `Shop.Web.Pages.OrderList.Reload ${LIST}:24`])
    expect(callers.every((r) => r.resolution === 'resolved' && r.via?.qualified_name === 'Shop.Web.Services.IOrderService.GetAsync')).toBe(true)
  })

  it('cites a call in markup, `@TotalText()` and `@await Orders.CountAsync()`, from the component class at its line', () => {
    expect(seen(relations('OrderList.TotalText', LIST, ['calls']))).toEqual([`Shop.Web.Pages.OrderList ${LIST}:17`])
    expect(seen(relations('OrderService.CountAsync', SERVICES, ['calls']))).toEqual([`Shop.Web.Pages.Pages_Index ${INDEX}:5`])
  })

  it('cites an event handler, `@onclick="Reload"`, as a use of the method, and a property read in markup, `@Model.Total`, as a reference at its line', () => {
    const handlers = relations('OrderList.Reload', LIST, ['references'])
    expect(handlers.map((r) => [r.other.qualified_name, r.detail?.use])).toEqual([['Shop.Web.Pages.OrderList', 'method_group']])
    expect(relations('OrderRow.Save', ROW, ['references']).map((r) => [r.other.qualified_name, r.site.start_line, r.detail?.use])).toEqual([['Shop.Web.Components.OrderRow', 4, 'method_group']])
    expect(seen(relations('IndexModel.Total', MODEL, ['references']))).toEqual([`Shop.Web.Pages.IndexModel.OnGetAsync ${MODEL}:10`, `Shop.Web.Pages.Pages_Index ${INDEX}:4`])
    expect(seen(relations('Order.Name', SERVICES, ['references']))).toEqual([`Shop.Web.Components.OrderRow ${ROW}:2`])
  })

  it('reads a handler through a method of the page model that markup calls, `@Model.Greeting()`', () => {
    expect(seen(relations('IndexModel.Greeting', MODEL, ['calls']))).toEqual([`Shop.Web.Pages.Pages_Index ${INDEX}:6`])
  })
})

describe('FR9643 an @inject is a property and an injects of the type it names', () => {
  it('relates each component and page that injects IOrderService to it at the directive', () => {
    expect(seen(relations('IOrderService', SERVICES, ['injects']))).toEqual([`Shop.Web.Pages.OrderList ${LIST}:2`, `Shop.Web.Pages.Pages_Index ${INDEX}:3`])
  })
})

describe('FR9644 a tag with a capital letter renders the component of that name', () => {
  it('relates the component that has the tag to the one it names at the tag, resolved through the imports file', () => {
    expect(seen(relations('OrderRow', ROW, ['renders']))).toEqual([`Shop.Web.Pages.Missing Shop.Web/Pages/Missing.razor:3`, `Shop.Web.Pages.OrderList ${LIST}:13`])
  })

  it('leaves a tag that binds nowhere unresolved with its name and the reason, and records no relation for a component nothing renders', () => {
    const rels = relations('Missing', 'Shop.Web/Pages/Missing.razor', ['renders'], 'out')
    expect(rels.filter((r) => r.resolution === 'unresolved').map((r) => [r.detail?.name, r.reason, r.site.start_line])).toEqual([['UnknownWidget', 'unknown_name', 1], ['Charts.Chart', 'unknown_name', 2]])
    expect(relations('Banner', 'Shop.Web/Components/Banner.razor', ['renders'])).toEqual([])
  })

  it('marks the file whose tag does not bind as partial in its resolved calls, and the one that renders only what binds as complete', () => {
    withSnapshot(d, (db) => {
      const caps = (p: string) => JSON.parse((db.prepare('select capabilities from file where path = ?').get(p) as { capabilities: string }).capabilities) as Record<string, string>
      expect(caps('Shop.Web/Pages/Missing.razor').resolved_calls).toBe('partial')
      expect(caps(LIST).resolved_calls).toBe('complete')
    })
  })
})

describe('FR9645 @page, @using, @model and an imports file give a page its route, its namespaces and its model', () => {
  it('makes a routable component and a Razor Page an endpoint that exposes its class, cited at the @page line', () => {
    withSnapshot(d, (db) => {
      const exposed = db.prepare(`select e.qualified_name as endpoint, c.qualified_name as target, f.path, ev.start_line as line from assertion a join symbol e on e.id = a.source_id join symbol c on c.id = a.target_id
        join assertion_evidence ae on ae.assertion_id = a.id join evidence ev on ev.id = ae.evidence_id join file f on f.id = ev.file_id where a.type = 'exposes' and f.path in (?, ?) order by f.path`).all(LIST, INDEX)
      expect(exposed).toEqual([{ endpoint: 'ANY /', target: 'Shop.Web.Pages.Pages_Index', path: INDEX, line: 1 }, { endpoint: 'GET orders', target: 'Shop.Web.Pages.OrderList', path: LIST, line: 1 }])
    })
  })

  it('binds the @model type, and a name the imports file brings in, from the namespaces the file is in', () => {
    expect(relations('IndexModel', MODEL, ['references']).map((r) => [r.other.qualified_name, r.site.start_line, r.detail?.use])).toEqual([['Shop.Web.Pages.Pages_Index.Model', 2, 'type']])
    expect(seen(relations('Order', SERVICES, ['references']))).toContain(`Shop.Web.Pages.OrderList.items ${LIST}:20`)
  })
})

describe('FR9646 every fact is cited in the file\'s own bytes', () => {
  it('slices the evidence of a call, a tag, an inject and a markup read to the text the file holds', () => {
    withSnapshot(d, (db) => {
      const slice = (rels: Rel[], line: number) => evidenceSlice(d, db, rels.find((r) => r.site.start_line === line)!.evidence_ids[0]!)
      expect(slice(relations('OrderService.GetAsync', SERVICES, ['calls']), 22)).toBe('Orders.GetAsync()')
      expect(slice(relations('OrderRow', ROW, ['renders']), 13)).toBe('OrderRow')
      expect(slice(relations('IOrderService', SERVICES, ['injects']), 2)).toBe('IOrderService')
      expect(slice(relations('OrderService.CountAsync', SERVICES, ['calls']), 5)).toBe('Orders.CountAsync()')
      expect(slice(relations('OrderList.TotalText', LIST, ['calls']), 17)).toBe('TotalText()')
    })
  })
})

describe('FR9647 find_unused does not list what only a .razor or .cshtml file uses', () => {
  it('lists the component and the method nothing uses, and not the service method, the component, the handlers or the pages that a file uses', () => {
    const rows = tool(d, 'find_unused', { path_prefix: 'Shop.Web', kinds: ['method', 'class', 'property'], limits: { max_rows: 100 } }).data.symbols as Array<{ qualified_name: string; group: string }>
    const unused = rows.filter((r) => r.group === 'unused').map((r) => r.qualified_name).sort()
    expect(unused).toContain('Shop.Web.Components.Banner')
    expect(unused).toContain('Shop.Web.Pages.Missing')
    for (const used of ['Shop.Web.Components.OrderRow', 'Shop.Web.Components.OrderRow.Save', 'Shop.Web.Pages.OrderList', 'Shop.Web.Pages.OrderList.Reload', 'Shop.Web.Pages.OrderList.TotalText', 'Shop.Web.Pages.Pages_Index', 'Shop.Web.Services.OrderService.GetAsync', 'Shop.Web.Services.IOrderService.GetAsync', 'Shop.Web.Pages.IndexModel.Total', 'Shop.Web.Pages.IndexModel.Greeting'])
      expect(unused, used).not.toContain(used)
  })
})

describe('FR9648 what the reading of a file cannot follow is partial, with the reason, never silently missing', () => {
  it('marks a file whose @code block is never closed as partial in its syntax, and cites the construct it could not follow with the reason', () => {
    withSnapshot(d, (db) => {
      const caps = (p: string) => JSON.parse((db.prepare('select capabilities from file where path = ?').get(p) as { capabilities: string }).capabilities) as Record<string, string>
      expect(caps('Shop.Web/Pages/Broken.razor').syntax).toBe('partial')
      expect(caps(LIST).syntax).toBe('complete')
    })
    const gaps = relations('Broken', 'Shop.Web/Pages/Broken.razor', ['references'], 'out').filter((r) => r.resolution === 'unresolved')
    expect(gaps.map((r) => [r.reason, r.detail?.rule, r.detail?.why, r.site.start_line])).toEqual([['outside_capability', 'razor_gap', 'an @code block is not closed', 2]])
    expect(relations('OrderList', LIST, ['references'], 'out').filter((r) => r.resolution === 'unresolved')).toEqual([])
  })

  it('under a trusted build, where the generator\'s own trees cannot be mapped back, fails the files with the reason in the index\'s answer and keeps reading the C# files', async () => {
    const repo = tmpDir('pm-razor-trust-')
    fs.cpSync(fixtureRepo('cs-razor'), repo, { recursive: true })
    const dir = tmpDir()
    initDataDir(dir)
    const catalog = Catalog.open(dir)
    const id = catalog.addRepository(repo).id
    catalog.grantTrust(id, 'test')
    catalog.close()
    const result = await indexRepository(dir, id)
    expect([result.analysisMode, result.fallbacks]).toEqual(['trusted_build', [{ adapter: 'csharp', files: 7, reason: 'razor_not_read_in_trusted_build' }]])
    withSnapshot(dir, (db) => {
      const rows = db.prepare("select path, disposition from file where path like '%.razor' or path like '%.cshtml' or path like '%.cs' order by path").all() as Array<{ path: string; disposition: string }>
      expect(rows.filter((r) => /\.(razor|cshtml)$/.test(r.path)).map((r) => r.disposition)).toEqual(Array(7).fill('failed'))
      expect(rows.filter((r) => r.path.endsWith('.cs')).map((r) => r.disposition)).toEqual(Array(3).fill('indexed'))
    })
  }, 240000)
})

describe('FR9649 the C# adapter version reflects the Razor reading', () => {
  it('the C# adapter is version 0.1.17 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1017)
  })
})

describe('FR9651 the documentation says what the Razor reading does not follow', () => {
  it('names the generator-free reading and its limits in docs/proofmesh/languages.md', () => {
    const doc = fs.readFileSync(`${ROOT}/docs/proofmesh/languages.md`, 'utf8')
    expect(doc).toMatch(/Razor \(#881/)
    for (const limit of ['without running the Razor source generator', 'component parameter', 'tag helpers', 'trusted build']) expect(doc).toContain(limit)
  })
})
