import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #633, FR3150 and FR3151: a repository with a src/ layout imports its package by name (`import pkg`), which Pyright finds only when src is a search path.
const REPO = {
  'src/pkg/__init__.py': 'from .utils import echo as echo\nfrom .core import Thing as Thing\n',
  'src/pkg/utils.py': 'def echo(x):\n    return x\n',
  'src/pkg/core.py': 'from pkg.utils import echo\n\nclass Thing:\n    pass\n\ndef run():\n    echo(1)\n\ndef hook(echo):\n    echo(2)\n',
  'tests/test_core.py': 'import pkg\nfrom pkg.core import run\n\ndef test_run():\n    run()\n    pkg.echo(2)\n    return pkg.Thing()\n',
}

describe('FR3150 FR3151 Python in a src layout', () => {
  it('binds the calls an absolute import of a package under src/ names', async () => {
    const { dataDir } = await indexedRepo(REPO)
    const rows = withSnapshot(dataDir, (db) => db.prepare("select resolution, count(*) as n from assertion where type = 'calls' group by resolution").all() as Array<{ resolution: string; n: number }>)
    // `hook` calls its own parameter, which is no declaration; that call stays unresolved and its file is still analysed.
    expect(rows).toEqual([{ resolution: 'resolved', n: 4 }, { resolution: 'unresolved', n: 1 }])
  }, 120000)

  it('resolves an absolute import to the file under src/', async () => {
    const { dataDir } = await indexedRepo(REPO)
    const imports = withSnapshot(dataDir, (db) => db.prepare("select src.path, dst.path from assertion a join file src on src.id = a.source_id join file dst on dst.id = a.target_id where a.type = 'imports' and src.path like 'tests/%' order by dst.path").raw().all())
    expect(imports).toEqual([['tests/test_core.py', 'src/pkg/__init__.py'], ['tests/test_core.py', 'src/pkg/core.py']])
  }, 120000)

  it('makes a name imported through a re-export depend on the file that declares it', async () => {
    const { dataDir } = await indexedRepo({ ...REPO, 'src/pkg/api.py': 'from .core import *\n', 'tests/test_thing.py': 'from pkg import Thing\n', 'tests/test_api.py': 'from pkg.api import Thing\n' })
    const imports = (file: string) => withSnapshot(dataDir, (db) => db.prepare("select dst.path from assertion a join file src on src.id = a.source_id join file dst on dst.id = a.target_id where a.type = 'imports' and src.path = ? order by dst.path").pluck().all(file))
    expect(imports('tests/test_thing.py')).toEqual(['src/pkg/__init__.py', 'src/pkg/core.py'])
    expect(imports('tests/test_api.py')).toEqual(['src/pkg/api.py', 'src/pkg/core.py'])
  }, 120000)

  it('records the class a module attribute, a created object and a re-export use', async () => {
    const { dataDir } = await indexedRepo(REPO)
    const uses = withSnapshot(dataDir, (db) => db.prepare("select json_extract(a.detail, '$.use'), e.start_line from assertion a join symbol t on t.id = a.target_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'references' and t.name = 'Thing' order by f.path").raw().all())
    expect(uses).toEqual([['reexport', 2], ['create', 7]])
  }, 120000)
})

// #633, FR3152: click's `get_help_option` defines `show_help` and passes it as `callback=`, so it reaches the `echo` that function calls.
describe('FR3152 Python callbacks a function defines and passes on', () => {
  it('reaches the nested function from its definer as a call marked passed', async () => {
    const { dataDir } = await indexedRepo({
      'app.py': 'def echo(x):\n    return x\n\ndef option(callback=None):\n    return callback\n\ndef make():\n    def show(v):\n        echo(v)\n    return option(callback=show)\n',
    })
    const edges = withSnapshot(dataDir, (db) => db.prepare("select s.name, t.name, json_extract(a.detail, '$.passed') from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'calls' and a.resolution = 'resolved' order by s.name, t.name").raw().all())
    expect(edges).toEqual([['make', 'option', null], ['make', 'show', 'true'], ['show', 'echo', null]])
  }, 120000)
})
