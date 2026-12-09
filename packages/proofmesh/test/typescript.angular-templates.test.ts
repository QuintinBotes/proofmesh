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

describe('FR9962 FR9963 impact through an Angular template', () => {
  it('lists the component a template calls and the component that renders it, not their members, and reads the template rows as inferred', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('ts-angular'))
    const open = (tool(dataDir, 'find_symbols', { text: 'open' }).data.symbols as Array<{ id: string }>)[0]!
    const rows = tool(dataDir, 'analyze_impact', { subject_ids: [open.id], envelope: 'full' }).data.dependents as Array<{ name: string; depth: number; relationship: string; basis: string }>
    expect(rows.map((r) => [r.name, r.depth, r.relationship, r.basis])).toEqual([['OrderRowComponent', 1, 'calls', 'inferred'], ['OrderListComponent', 2, 'renders', 'inferred']])
  }, 180000)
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

describe('FR9620 a templateUrl names any HTML file, and one that cannot be read is a limitation', () => {
  const index = (d: string, repo: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0) }
  const repoWith = (component: string, html?: string) => {
    const repo = tmpDir('pm-ng-')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), '{ "name": "ng", "private": true, "dependencies": { "@angular/core": "20.3.28" } }')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "experimentalDecorators": true }, "include": ["src"] }')
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), `import { Component } from '@angular/core'\n\n${component}\nexport class App {\n  save() {}\n}\n`)
    if (html !== undefined) fs.writeFileSync(path.join(repo, 'src', 'app.html'), html)
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    index(d, repo)
    return d
  }
  const facts = (d: string) => withSnapshot(d, (db) => db.prepare("select a.type, a.resolution, a.reason, a.detail, t.qualified_name as dst from assertion a left join symbol t on t.id = a.target_id where a.detail like '%angular_template%' order by 1, 4").all() as Array<{ type: string; resolution: string; reason: string | null; detail: string; dst: string | null }>)

  it('FR9620 a template named app.html (not *.component.html) is read: its save() is a call of the component', () => {
    const d = repoWith("@Component({ selector: 'app-root', templateUrl: './app.html' })", '<button (click)="save()">Save</button>\n')
    expect(facts(d).map((f) => [f.type, f.resolution, f.dst?.split('.').pop()])).toEqual([['calls', 'resolved', 'save']])
  }, 180000)

  it('FR9620 a templateUrl file that is missing is an unresolved fact naming the reason, not silence', () => {
    const d = repoWith("@Component({ selector: 'app-root', templateUrl: './gone.html' })")
    const got = facts(d)
    expect(got.map((f) => [f.type, f.resolution, f.reason])).toEqual([['references', 'unresolved', 'outside_capability']])
    expect(JSON.parse(got[0]!.detail)).toMatchObject({ rule: 'angular_template', why: expect.stringContaining('src/gone.html') })
  }, 180000)
})

describe('FR9620 a template edit changes the patched snapshot as a cold index', () => {
  it('FR9620 editing app.html (not *.component.html) re-analyses its component: the patched snapshot equals a cold index of the same tree', () => {
    const repo = tmpDir('pm-ng-')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), '{ "name": "ng", "private": true, "dependencies": { "@angular/core": "20.3.28" } }')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "experimentalDecorators": true }, "include": ["src"] }')
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), "import { Component } from '@angular/core'\n\n@Component({ selector: 'app-root', templateUrl: './app.html' })\nexport class App {\n  save() {}\n  total() {}\n}\n")
    const html = path.join(repo, 'src', 'app.html')
    fs.writeFileSync(html, '<button (click)="save()">Save</button>\n')
    const fresh = () => { const d = tmpDir(); for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
    const calls = (d: string) => withSnapshot(d, (db) => (db.prepare("select t.qualified_name from assertion a join symbol t on t.id = a.target_id where a.type = 'calls' and a.detail like '%angular_template%' order by 1").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name.split('.').pop()))
    const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
    const index = (d: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]! }
    const d = fresh()
    index(d)
    expect(calls(d)).toEqual(['save'])
    fs.writeFileSync(html, '<button (click)="total()">Total</button>\n')
    const warm = dump(d, index(d))
    expect(calls(d)).toEqual(['total'])
    const cold = fresh()
    expect(warm).toBe(dump(cold, index(cold)))
  }, 300000)

  it('FR9620 a templateUrl outside the workspace is an unresolved reference naming it, not silence', () => {
    const repo = tmpDir('pm-ng-')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), '{ "name": "ng", "private": true, "dependencies": { "@angular/core": "20.3.28" } }')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "experimentalDecorators": true }, "include": ["src"] }')
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), "import { Component } from '@angular/core'\n\n@Component({ selector: 'app-root', templateUrl: '../../outside.html' })\nexport class App {\n  save() {}\n}\n")
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
    const rows = withSnapshot(d, (db) => db.prepare("select a.type, a.resolution, a.reason, a.detail from assertion a where a.detail like '%angular_template%'").all() as Array<{ type: string; resolution: string; reason: string; detail: string }>)
    expect(rows.map((r) => [r.type, r.resolution, r.reason])).toEqual([['references', 'unresolved', 'outside_capability']])
    expect(JSON.parse(rows[0]!.detail).why).toContain('outside.html')
  }, 180000)
})

describe('FR9619 each requirement of #882 is traced and specified', () => {
  it('FR9619 FR9610 to FR9618 each have a traceability entry naming a test and a MUST line in the specification', () => {
    const items = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')).items as Record<string, string[]>
    const spec = fs.readFileSync(path.join(ROOT, 'specs', '001-proofmesh-foundation', 'spec.md'), 'utf8')
    for (let n = 9610; n <= 9620; n++) {
      expect(items[`FR${n}`]?.length, `FR${n}`).toBeGreaterThan(0)
      expect(spec, `FR${n}`).toMatch(new RegExp(`^- FR${n}: MUST `, 'm'))
    }
  })
})

describe('FR9860 only an HTML file a component names invalidates the TypeScript tier', () => {
  const index = (d: string, repo: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return r.stdout }
  const repoOf = () => {
    const repo = tmpDir('pm-ng-')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), '{ "name": "ng", "private": true, "dependencies": { "@angular/core": "20.3.28" } }')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "experimentalDecorators": true }, "include": ["src"] }')
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), "import { Component } from '@angular/core'\n\n@Component({ selector: 'app-root', templateUrl: './app.html' })\nexport class App {\n  save() {}\n}\n")
    fs.writeFileSync(path.join(repo, 'src', 'app.html'), '<button (click)="save()">Save</button>\n')
    fs.writeFileSync(path.join(repo, 'docs', 'index.html'), '<h1>Docs</h1>\n')
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    return { repo, d }
  }

  it('FR9860 FR9861 FR9862 an edit to an HTML file no component names reuses every TypeScript fact; an edit to the named template does not', () => {
    const { repo, d } = repoOf()
    index(d, repo)
    fs.writeFileSync(path.join(repo, 'docs', 'index.html'), '<h1>Docs, edited</h1>\n')
    expect(index(d, repo)).toMatch(/reused the facts of (\d+) of \1 files/)
    fs.writeFileSync(path.join(repo, 'src', 'app.html'), '<button (click)="save()">Save it</button>\n')
    expect(index(d, repo)).not.toMatch(/reused the facts of (\d+) of \1 files/)
  }, 300000)
})
