import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { rubyHeritage } from '../src/scip/ruby-heritage.js'
import { encode, type Doc } from './helpers-scip.js'
import { cli, indexedRepo, ROOT, tmpDir, withSnapshot } from './helpers.js'

// FR7000 to FR7005: what a Ruby `require` imports and what a Ruby class inherits, in the syntax tier and in a scip-ruby index, and the truth the benchmark derives for both.
const BENCH = path.join(ROOT, 'bench/graph-bench')
const py = (body: string, input: unknown) => spawnSync('python3', ['-B', '-I', '-c', `import json, runpy, sys\nsys.path.insert(0, ${JSON.stringify(BENCH)})\n${body}`], { input: JSON.stringify(input), encoding: 'utf8' })

/** The `imports` rows of a file as [line, resolution, the files its candidates are in]. */
const importsOf = (db: Database.Database, file: string) => (db.prepare("select a.id, a.resolution, min(ev.start_line) as line from assertion a join file f on f.id = a.source_id join assertion_evidence ae on ae.assertion_id = a.id join evidence ev on ev.id = ae.evidence_id where a.type = 'imports' and a.origin = 'syntax' and f.path = ? group by a.id order by line").all(file) as Array<{ id: string; resolution: string; line: number }>)
  .map((r) => [r.line, r.resolution, (db.prepare('select distinct f.path as p from assertion_candidate c join symbol s on s.id = c.symbol_id join file f on f.id = s.file_id where c.assertion_id = ? order by p').all(r.id) as Array<{ p: string }>).map((c) => c.p)])

const shop = {
  'lib/shop.rb': 'require "shop/cart"\nrequire_relative "shop/base"\nautoload :Wide, "shop/wide"\nrequire "json"\n',
  'lib/shop/base.rb': 'module Shop\n  class Base\n  end\n  module Mixin\n  end\nend\n',
  'lib/shop/cart.rb': 'require_relative "base"\nmodule Shop\n  class Cart < Base\n    include Mixin\n    prepend Mixin\n  end\nend\n',
  'lib/shop/wide.rb': 'module Shop\n  class Wide\n  end\nend\n',
}

describe('FR7000 a Ruby require reaches the file Ruby would load', () => {
  it('FR7000 a file under spec/ also sees spec/, as RSpec puts it on the load path, so `require "spec_helper"` imports spec/spec_helper.rb and a spec reaches what the helper requires', async () => {
    const { dataDir } = await indexedRepo({
      'gem/gem.gemspec': 'Gem::Specification.new { |s| s.name = "gem" }\n',
      'gem/lib/gem.rb': 'module Gem2\n  class Kit\n  end\nend\n',
      'gem/spec/spec_helper.rb': 'require "gem"\n',
      'gem/spec/kit_spec.rb': 'require "spec_helper"\n\nGem2::Kit.new\n',
      'gem/lib/other.rb': 'require "spec_helper"\n',
    })
    const found = withSnapshot(dataDir, (db) => ({ spec: importsOf(db, 'gem/spec/kit_spec.rb'), helper: importsOf(db, 'gem/spec/spec_helper.rb'), lib: importsOf(db, 'gem/lib/other.rb').map((r) => r[1]) }))
    expect(found.spec).toEqual([[1, 'candidate', ['gem/spec/spec_helper.rb']]])
    expect(found.helper).toEqual([[1, 'candidate', ['gem/lib/gem.rb']]])
    // Outside spec/ the directory is not on the load path.
    expect(found.lib).toEqual(['unresolved'])
  }, 240000)
})

describe('FR7001 FR7002 a scip-ruby index records no require and no implementation, so both are read from the index and the syntax tier together', () => {
  const P = 'scip-ruby gem shop 1.0 '
  const span = (file: string, needle: string, line = 0) => {
    const lines = shop[file as keyof typeof shop].split('\n'), l = lines.findIndex((x, i) => i >= line && x.includes(needle)), c = lines[l]!.indexOf(needle)
    return [l, c, c + needle.length]
  }
  const def = (file: string, symbol: string, name: string, line = 0) => ({ symbol: `${P}${symbol}`, range: span(file, name, line), def: true })

  function indexed() {
    const repo = fs.realpathSync(tmpDir('pm-rubyscip-'))
    for (const [p, t] of Object.entries(shop)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), t) }
    // The only symbol in a require statement is the method it calls: scip-ruby has no occurrence for the file.
    const require = (file: string, at: number) => ({ symbol: 'scip-ruby gem sorbet-runtime 0.0 Kernel#require().', range: span(file, 'require', at) })
    const docs: Doc[] = [
      { path: 'lib/shop.rb', language: 'ruby', typed: true, occurrences: [require('lib/shop.rb', 0), require('lib/shop.rb', 3)] },
      { path: 'lib/shop/base.rb', language: 'ruby', typed: true, occurrences: [def('lib/shop/base.rb', 'Shop#', 'Shop'), def('lib/shop/base.rb', 'Shop#Base#', 'Base'), def('lib/shop/base.rb', 'Shop#Mixin#', 'Mixin')] },
      { path: 'lib/shop/cart.rb', language: 'ruby', typed: true, occurrences: [
        require('lib/shop/cart.rb', 0), def('lib/shop/cart.rb', 'Shop#', 'Shop'), def('lib/shop/cart.rb', 'Shop#Cart#', 'Cart'),
        { symbol: `${P}Shop#Base#`, range: span('lib/shop/cart.rb', 'Base', 2) }, { symbol: `${P}Shop#Mixin#`, range: span('lib/shop/cart.rb', 'Mixin', 3) }, { symbol: `${P}Shop#Mixin#`, range: span('lib/shop/cart.rb', 'Mixin', 4) },
      ] },
      { path: 'lib/shop/wide.rb', language: 'ruby', typed: true, occurrences: [def('lib/shop/wide.rb', 'Shop#', 'Shop'), def('lib/shop/wide.rb', 'Shop#Wide#', 'Wide')] },
    ]
    const index = path.join(tmpDir('pm-rubyscip-index-'), 'shop.scip')
    fs.writeFileSync(index, encode(repo, 'scip-ruby', docs))
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['scip', 'add', repo, index], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
    return d
  }

  it('FR7001 a require, require_relative and autoload of a repository file are candidates for that file, and one of the standard library stays unresolved, not an external of Kernel#require', () => {
    const d = indexed()
    const found = withSnapshot(d, (db) => ({ shop: importsOf(db, 'lib/shop.rb'), cart: importsOf(db, 'lib/shop/cart.rb'), external: (db.prepare("select count(*) as n from assertion where type = 'imports' and resolution = 'resolved_external'").get() as { n: number }).n }))
    expect(found.shop).toEqual([[1, 'candidate', ['lib/shop/cart.rb']], [2, 'candidate', ['lib/shop/base.rb']], [3, 'candidate', ['lib/shop/wide.rb']], [4, 'unresolved', []]])
    expect(found.cart).toEqual([[1, 'candidate', ['lib/shop/base.rb']]])
    expect(found.external).toBe(0)
  }, 240000)

  it('FR7002 a superclass and an include or prepend are `inherits` rows from the class the index defines to the type it has an occurrence for, with the relation the syntax tier read', () => {
    const d = indexed()
    const rows = withSnapshot(d, (db) => (db.prepare("select s.qualified_name as src, t.qualified_name as dst, a.resolution, a.origin, a.detail from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.adapter = 'scip' and a.type = 'inherits' order by s.qualified_name, t.qualified_name, a.detail").all() as Array<Record<string, string>>)
      .map((r) => [r.src, r.dst, r.resolution, r.origin, (JSON.parse(r.detail ?? 'null') as { relation?: string } | null)?.relation ?? null]))
    expect(rows).toEqual([
      ['lib/shop/cart:Shop.Cart', 'lib/shop/base:Shop.Base', 'resolved', 'semantic_resolver', null],
      ['lib/shop/cart:Shop.Cart', 'lib/shop/base:Shop.Mixin', 'resolved', 'semantic_resolver', 'include'],
      ['lib/shop/cart:Shop.Cart', 'lib/shop/base:Shop.Mixin', 'resolved', 'semantic_resolver', 'prepend'],
    ])
  }, 240000)

  it('FR7002 the type is the last type occurrence inside the statement: `Rack::Protection::Base` names Base, not Rack; a statement with no type occurrence names none', () => {
    const at = (symbol: string, start: number, end: number) => ({ symbol, start_byte: start, end_byte: end })
    const occurrences = [at('p Rack#', 20, 24), at('p Rack#Protection#', 26, 36), at('p Rack#Protection#Base#', 38, 42), at('p Rack#Protection#Base#name().', 43, 47)]
    expect(rubyHeritage({ start_byte: 20, end_byte: 42 }, occurrences)).toBe('p Rack#Protection#Base#')
    expect(rubyHeritage({ start_byte: 20, end_byte: 36 }, occurrences)).toBe('p Rack#Protection#')
    expect(rubyHeritage({ start_byte: 43, end_byte: 47 }, occurrences)).toBeUndefined()
  })
})

describe('FR7003 FR7004 the Ruby truth: imports from Ruby\'s own parser and load path, implementers from Sorbet\'s symbol table', () => {
  const P = 'scip-ruby gem shop 1.0 '
  it('FR7003 an import row of the truth run is an edge of the import graph between tracked files; a row outside the tracked files is none', () => {
    const rows = [['import', 'a.rb', 'b.rb'], ['import', 'a.rb', 'x/gone.rb'], ['import', 'b.rb', 'c.rb'], ['import', 'c.rb', 'c.rb']]
    const result = py(`from scip_truth import Facts, derive
f = Facts(json.load(sys.stdin), {'a.rb', 'b.rb', 'c.rb'}, lambda p, n: '', {'imports': 'ruby'})
print(json.dumps({'imports': {k: sorted(v) for k, v in f.imports.items()}, 'importers': sorted(derive(f, {'class': 'importers', 'path': 'c.rb'})['items']), 'dependents': sorted(derive(f, {'class': 'dependents', 'path': 'c.rb'})['items'])}))`, rows)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ imports: { 'a.rb': ['b.rb'], 'b.rb': ['c.rb'] }, importers: ['b.rb'], dependents: ['a.rb', 'b.rb'] })
  })

  const node = (id: number, name: string, extra: object = {}, kind = 'CONSTANT', children: object[] = []) => ({ id, name: { kind, name }, kind: 'CLASS_OR_MODULE', children, ...extra })
  const index = { documents: [
    { relative_path: 'lib/a.rb', occurrences: ['Shop#', 'Shop#Base#', 'Shop#Mixin#', 'Shop#Outer#', 'Shop#Cart#', 'Shop#Capture#', 'Shop#Tracking#', 'Shop#Page#', 'Shop#Outer#`<describe \'x\'>`#', 'Shop#Outer#`<describe \'x\'>`#Fake#'].map((s) => ({ symbol: `${P}${s}`, symbol_roles: 1 })) },
  ] }
  const run = (table: unknown) => py(`m = runpy.run_path(${JSON.stringify(path.join(BENCH, 'go-truth.py'))})\nd = json.load(sys.stdin)\nprint(json.dumps(sorted(r[2:] and [r[2], r[3]['symbol']] for r in m['sorbet_implementations'](d['table'], d['index'], 'shop@1.0'))))`, { table, index })
  const tree = (children: object[]) => node(1, '<root>', { superClass: 48 }, 'CONSTANT', [node(2, 'Shop', {}, 'CONSTANT', children)])

  it('FR7004 a class implements its superclass and the modules it includes or prepends, directly: a module only another mixin brings in is not its own; Object, an outside type and a Sorbet describe scope are none', () => {
    const result = run(tree([
      node(3, 'Base'), node(4, 'Mixin'), node(5, 'Tracking'), node(6, 'Capture', { mixins: [5] }),
      node(7, 'Cart', { superClass: 3, mixins: [4] }), node(8, 'Page', { superClass: 48, mixins: [6, 5, 99] }),
      node(9, 'Outer', {}, 'CONSTANT', [node(10, '<describe \'x\'>', { superClass: 9 }, 'CONSTANT', [node(11, 'Fake', { superClass: 3 })])]),
    ]))
    expect(result.status, result.stderr).toBe(0)
    const sym = (s: string) => `${P}${s}`
    expect(JSON.parse(result.stdout)).toEqual([
      [sym('Shop#Capture#'), sym('Shop#Tracking#')], [sym('Shop#Cart#'), sym('Shop#Base#')], [sym('Shop#Cart#'), sym('Shop#Mixin#')],
      [sym('Shop#Outer#`<describe \'x\'>`#Fake#'), sym('Shop#Base#')], [sym('Shop#Page#'), sym('Shop#Capture#')],
    ])
  })

  it('FR7004 a Sorbet class that names a type the index defines but is itself no symbol of the index fails the run rather than guess', () => {
    const result = run(tree([node(3, 'Base'), node(7, 'Ghost', { superClass: 3 })]))
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Shop::Ghost')
  })

  it('FR7005 a class reopened in several files is one implementer: a row at any of its reopenings is scored as its first declaration', () => {
    const rows = [
      ['site', 'a.rb', 0, `${P}Shop#Cart#`, 1, [0, 6, 10], null], ['site', 'b.rb', 0, `${P}Shop#Cart#`, 1, [4, 6, 10], null],
      ['site', 'a.rb', 0, `${P}Shop#Cart#`, 1, [9, 6, 10], null], ['symbol', 'a.rb', `${P}Shop#Cart#`, 0, 'Cart'],
    ]
    const result = py(`from scip_truth import Facts
from go_callers import declared
f = Facts(json.load(sys.stdin), {'a.rb', 'b.rb'}, lambda p, n: '', {'reopened': True})
row = lambda path, a, b: {'path': path, 'start_line': a, 'end_line': b}
print(json.dumps([declared(f, row('b.rb', 4, 9)), declared(f, row('a.rb', 8, 12)), declared(f, row('b.rb', 20, 30))]))`, rows)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([['a.rb', 1], ['a.rb', 1], ['b.rb', 20]])
  })
})
