import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

// #1254: a view name that reaches Controller.View through a wrapper chain and a field of a data object is not followed. The reason says what the
// walk saw, a view with no renderer listed carries a limitation, and an injects answer says when a class is fetched through a generic accessor.
// The expected answers are written by hand from the files of fixtures/cs-mvc-wrapper-1254. FR12043 is the traceability entry and changelog line.
const PRINT = 'Shop.Web/Views/Invoices/Print.cshtml'
const CONTROLLERS = 'Shop.Web/Controllers/InvoicesController.cs'

let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-mvc-wrapper-1254'))) }, 240000)

const classId = (name: string, path: string) => ({ name, path })
const limits = (name: string, input: Record<string, unknown>) => tool(d, name, input).limitations as string[]
const viewClass = () => withSnapshot(d, (db) => (db.prepare("select s.name from symbol s join file f on f.id = s.file_id where f.path = ? and s.kind = 'class'").get(PRINT) as { name: string }).name)

describe('FR12040 a view call the forwarder walk cannot follow says what it saw', () => {
  it('names the field or object and the depth, not a missing view name', () => {
    const rows = (tool(d, 'get_relationships', { types: ['renders'], subject_id: classId('Print', CONTROLLERS), direction: 'out' }).data as unknown as { relationships: Array<{ resolution: string; detail: { why: string } }> }).relationships
    expect((tool(d, 'get_relationships', { types: ['renders'], subject_id: classId('Print', CONTROLLERS), direction: 'out', envelope: 'lean' }) as unknown as { text: string }).text).toContain('the view name passes through a field or object, or past two methods')
    expect(rows.map((r) => [r.resolution, r.detail.why])).toEqual([['unresolved', "View of the repository's controller reaches no Controller.View call the forwarder walk follows: the view name passes through a field or object, or past two methods, which it does not follow"]])
  })
})

describe('FR12041 analyze_impact and inbound renders on a .cshtml count the unresolved renders rows of its project', () => {
  const note = '2 unresolved renders rows in this view\'s project name a controller whose view call the walk could not follow (a view name passed through a field or object, or past two methods), so a .cshtml with no renderer listed may still be rendered.'
  it('marks an empty analyze_impact answer as possibly incomplete', () => {
    const env = tool(d, 'analyze_impact', { paths: [PRINT] })
    expect((env.data as unknown as { dependents: unknown[] }).dependents).toEqual([])
    expect(limits('analyze_impact', { paths: [PRINT] })).toContain(note)
  })
  it('marks an empty inbound renders answer the same way', () => {
    const input = { types: ['renders'], subject_id: classId(viewClass(), PRINT), direction: 'in' }
    expect((tool(d, 'get_relationships', input).data as unknown as { relationships: unknown[] }).relationships).toEqual([])
    expect(limits('get_relationships', input)).toContain(note)
  })
})

describe('FR12042 an injects answer with no rows says when the class is fetched through a generic accessor', () => {
  it('names Get<InvoiceLabeler>() as a container fetch, not an injection', () => {
    expect(limits('get_relationships', { types: ['injects'], subject_id: classId('InvoiceLabeler', CONTROLLERS), direction: 'in' }))
      .toContain('No injects row arrives at this class, but 1 file that uses it calls a generic accessor (Get<T>(), Resolve<T>()) with it as the type argument: it is fetched from the container there, not injected through a constructor, and that is no injects row.')
  })
  it('FR12183 says a service fetched through an accessor is not followed, whether or not a generic accessor was seen', () => {
    expect(limits('get_relationships', { types: ['injects'], subject_id: classId('Footer', CONTROLLERS), direction: 'in' }).some((l) => l.includes('a service fetched through an accessor (a property or method on a component) is not followed'))).toBe(true)
  })
  it('says nothing about a generic accessor for a class no accessor fetches', () => {
    expect(limits('get_relationships', { types: ['injects'], subject_id: classId('Footer', CONTROLLERS), direction: 'in' }).filter((l) => l.startsWith('No injects row'))).toEqual([])
  })
})
