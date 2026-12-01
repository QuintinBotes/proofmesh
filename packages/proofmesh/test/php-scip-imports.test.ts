import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { constrain } from '../src/indexer/constrained/index.js'
import { ROOT } from './helpers.js'

// FR6602: the index owns the symbols of the PHP files it has a document for, so a `use` in a file it has none for binds to a class there.
const TEXT = '<?php\nuse Slim\\Routing\\RouteCollector;\nuse Slim\\Missing;\n'
const producer = { id: 'syntax' }
const use = (module: string, line: number) => {
  const start = TEXT.split('\n').slice(0, line - 1).join('\n').length + 1, end = start + TEXT.split('\n')[line - 1]!.length
  return { rel: { type: 'imports', origin: 'syntax', source: { file: 'tests/bootstrap.php' }, site: { path: 'tests/bootstrap.php', range: { start_byte: start, end_byte: end, start_line: line, end_line: line } }, resolution: 'unresolved', reason: 'outside_capability', detail: { module } } as never, producer }
}
const klass = (p: string, id: string, qualified: string) => ({ producer: p, local_id: id, path: `${qualified.replace(/\./g, '/')}.php`, kind: 'class', name: qualified.split('.').at(-1)!, qualified_name: qualified, start: 0, end: 100 })
const read = (f: string) => (f === 'tests/bootstrap.php' ? Buffer.from(TEXT) : undefined)

describe('FR6602 a PHP use binds to a class the index declares', () => {
  it('FR6602 the class is a candidate under the index\'s own id, the row names its ids by producer, and a class nobody declares stays unresolved', () => {
    const syntax = { producer: 'syntax', local_id: 'm1', path: 'tests/bootstrap.php', kind: 'module', name: 'bootstrap', qualified_name: 'bootstrap', start: 0, end: 10 }
    const out = constrain([syntax, klass('scip', 'scip-1', 'Slim.Routing.RouteCollector')], [use('Slim\\Routing\\RouteCollector', 2), use('Slim\\Missing', 3)], read)
    expect(out[0]).toMatchObject({ qualified: true, rel: { resolution: 'candidate', candidates: ['scip:scip-1'], detail: { rule: 'php_use' } } })
    expect(out[1]).toMatchObject({ rel: { resolution: 'unresolved' } })
    expect(out[1]).not.toHaveProperty('qualified')
  })

  it('FR6602 a class of the syntax tier keeps its own id, unqualified, as before', () => {
    const out = constrain([klass('syntax', 'syn-1', 'Slim.Routing.RouteCollector')], [use('Slim\\Routing\\RouteCollector', 2)], read)
    expect(out[0]).toMatchObject({ rel: { resolution: 'candidate', candidates: ['syn-1'] } })
    expect(out[0]).not.toHaveProperty('qualified')
  })
})

describe('FR6603 the benchmark counts a file the truth lists even where the compiler wrote no document for it', () => {
  const scorer = path.join(ROOT, 'bench/graph-bench/go_callers.py')
  const grade = (rows: unknown[], cls: string) => spawnSync('python3', ['-B', '-c',
    "import json, runpy, sys\nmodule = runpy.run_path(sys.argv[1])\ndata = json.load(sys.stdin)\nprint(json.dumps(module['grade_class'](" + JSON.stringify(cls) + ", {'items': ['a.php', 'tests/bootstrap.php']}, {'rows': data, 'bytes': 1, 'ms': 1, 'snapshot': 's'}, None, {'a.php'}, 'syntax')))", scorer],
  { input: JSON.stringify(rows), encoding: 'utf8' })

  it('FR6603 a dependent in no compiler document is a hit when the truth lists it, and an outside row when it does not', () => {
    const result = grade([{ path: 'a.php' }, { path: 'tests/bootstrap.php' }, { path: 'extra.php' }], 'dependents')
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ hits: 2, reported: 2, expected: 2, outside_rows: 1 })
  })
})
