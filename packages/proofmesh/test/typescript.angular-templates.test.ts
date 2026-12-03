import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { runTool } from '../src/query/tools.js'
import { cli, evidenceSlice, ROOT, expectedFor, fixtureRepo, indexedDataDir, tmpDir, tool, withSnapshot } from './helpers.js'

const EXPECTED = expectedFor('ts-angular')
const order = (r: { path: string; template_line?: string; type: string; to: string | null; name?: string }) => JSON.stringify([r.path, r.template_line ?? '', r.type, r.to ?? '', r.name ?? ''])
const sorted = <T extends Parameters<typeof order>[0]>(xs: T[]) => [...xs].sort((a, b) => (order(a) < order(b) ? -1 : 1))

describe('FR9610 to FR9617 Angular component templates are read on fixtures/ts-angular', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedDataDir(fixtureRepo('ts-angular')))
  }, 180000)

  it('FR9610 FR9611 FR9612 FR9613 FR9614 FR9618 each call, member read and component tag of a templateUrl file (a .component.html is captured with the adapter inputs) or an inline template is a fact of the component, rule angular_template, with the template line; a tag no component in scope claims is unresolved with its name', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare(`
        select f.path, ev.start_line as line, a.type, s.qualified_name as src, t.qualified_name as dst, a.resolution, a.reason, a.origin, a.detail
        from assertion a join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id
        join assertion_evidence ae on ae.assertion_id = a.id join evidence ev on ev.id = ae.evidence_id join file f on f.id = ev.file_id
        where a.detail like '%angular_template%'`).all() as Array<{ path: string; line: number; type: string; src: string; dst: string | null; resolution: string; reason: string | null; origin: string; detail: string }>
      expect(new Set(rows.map((r) => r.origin))).toEqual(new Set(['framework_adapter']))
      const got = rows.map((r) => { const d = JSON.parse(r.detail); return { path: r.path, line: r.line, type: r.type, from: r.src.split(':')[1]!, to: r.dst?.split(':')[1] ?? null, resolution: r.resolution, reason: r.reason, ...(d.template_line ? { template_line: d.template_line } : {}), ...(d.name ? { name: d.name } : {}), rule: d.rule } })
      expect(new Set(got.map((r) => r.rule))).toEqual(new Set(['angular_template']))
      expect(sorted(got.map(({ rule, ...r }) => r))).toEqual(sorted(EXPECTED.facts))
    })
  })

  it('FR9615 an inline template\'s facts are at the name in the component file; an HTML template\'s at its templateUrl', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare(`
        select a.detail, ae.evidence_id from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence ev on ev.id = ae.evidence_id join file f on f.id = ev.file_id
        where a.type = 'calls' and a.detail like '%angular_template%' and f.path = 'src/app/order-row.component.ts' order by ev.start_byte`).all() as Array<{ evidence_id: string }>
      expect(rows.map((r) => evidenceSlice(dataDir, db, r.evidence_id))).toEqual(EXPECTED.inline_site_text)
      const html = db.prepare(`select ae.evidence_id from assertion a join assertion_evidence ae on ae.assertion_id = a.id join symbol t on t.id = a.target_id where a.type = 'calls' and t.qualified_name like '%.save'`).all() as Array<{ evidence_id: string }>
      expect(html.map((r) => evidenceSlice(dataDir, db, r.evidence_id))).toEqual(["'./order-list.component.html'"])
    })
  })

  it('FR9616 a method called only from a template has an inbound call from its component, and find_unused lists neither it nor a component a template renders', () => {
    const save = (tool(dataDir, 'find_symbols', { text: 'save' }).data.symbols as Array<{ id: string }>)[0]!
    const rows = runTool(dataDir, 'get_relationships', { subject_id: save.id, direction: 'in', types: ['calls'], envelope: 'lean' }).text!.split('\n').filter((l) => l && !l.startsWith('#'))
    expect(rows.map((l) => l.split(' ')[0])).toEqual(EXPECTED.inbound_save)
    const unused = (tool(dataDir, 'find_unused', {}).data.symbols as Array<{ qualified_name: string }>).map((s) => s.qualified_name).sort()
    expect(unused).toEqual(EXPECTED.unused)
  })
})

describe('FR9617 an edit to a templateUrl file re-analyses its component, from a warm cache as from a cold index', () => {
  const index = (d: string, repo: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]! }
  const fresh = (repo: string) => { const d = tmpDir(); for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
  const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
  const callsOf = (d: string) => withSnapshot(d, (db) => (db.prepare("select t.qualified_name from assertion a join symbol t on t.id = a.target_id where a.type = 'calls' and a.detail like '%angular_template%' and t.qualified_name like '%OrderListComponent.%' order by 1").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name.split('.').pop()))
  it('FR9617 replacing save() by total() in the HTML drops the call of save, as a cold index of the same tree does', () => {
    const repo = tmpDir('pm-ng-'), html = path.join(repo, 'src', 'app', 'order-list.component.html')
    fs.cpSync(fixtureRepo('ts-angular'), repo, { recursive: true })
    const d = fresh(repo)
    index(d, repo)
    expect(callsOf(d)).toEqual(['save', 'total'])
    fs.writeFileSync(html, fs.readFileSync(html, 'utf8').replace('save()', 'total()'))
    const warm = dump(d, index(d, repo))
    expect(callsOf(d)).toEqual(['total'])
    const cold = fresh(repo)
    expect(warm).toBe(dump(cold, index(cold, repo)))
  }, 300000)
})

describe('FR9619 each requirement of #882 is traced and specified', () => {
  it('FR9619 FR9610 to FR9618 each have a traceability entry naming a test and a MUST line in the specification', () => {
    const items = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')).items as Record<string, string[]>
    const spec = fs.readFileSync(path.join(ROOT, 'specs', '001-proofmesh-foundation', 'spec.md'), 'utf8')
    for (let n = 9610; n <= 9619; n++) {
      expect(items[`FR${n}`]?.length, `FR${n}`).toBeGreaterThan(0)
      expect(spec, `FR${n}`).toMatch(new RegExp(`^- FR${n}: MUST `, 'm'))
    }
  })
})
