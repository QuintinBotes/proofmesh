import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #856 FR9150 to FR9155, FR9156 (the entries and the changelog line): adding or deleting one Python file re-analyses only the files that can see the difference. Each step edits a tree whose facts are cached,
// indexes it, and compares the snapshot with a cold index of the same tree: equal rows prove the reused facts are the cold ones. Two Pyright servers share the files,
// and more files than one session takes (40) are indexed, so an added file moves files between servers and between sessions.
const FILES: Record<string, string> = {
  'pyproject.toml': '[project]\nname = "fx"\n',
  'pkg/__init__.py': '',
  'pkg/m1.py': 'def f1(x):\n    return x\n',
  'app/__init__.py': '',
  'app/main.py': "import json\nimport absentlib\nimport ns.leaf\nfrom pkg.m3 import f3\nfrom . import helper\n\n\ndef run(x):\n    json.dumps(x)\n    absentlib.get('u')\n    ns.leaf.go()\n    return f3(x) + helper.h(x)\n",
  'app/helper.py': 'def h(x):\n    return x\n',
  'app/late.py': 'import latens.mod\n\n\ndef late():\n    return latens.mod.go()\n',
  'ns/leaf.py': 'def go():\n    return 1\n',
  'lone/solo.py': 'def solo():\n    return 1\n',
  'other.py': 'def other():\n    return 1\n',
}
for (let k = 2; k <= 44; k++) FILES[`pkg/m${k}.py`] = `from pkg.m${k - 1} import f${k - 1}\n\n\ndef f${k}(x):\n    return f${k - 1}(x) + 1\n`
const ENV = { PROOFMESH_PYRIGHT_SERVERS: '2' }
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const remove = (repo: string, p: string) => fs.rmSync(path.join(repo, p))
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args], ENV).status).toBe(0)
  return d
}
/** The index's snapshot and how many files it analysed again (all of them when it reused nothing). */
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], ENV)
  expect(r.status, r.stderr).toBe(0)
  const reuse = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!, analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : -1 }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id], ENV); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#856 an added or deleted Python file re-analyses only the files that can see it', () => {
  const repo = tmpDir('pm-pyadd-')
  let warm = ''
  const all = () => { let n = 0; const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name)); else if (e.name.endsWith('.py')) n++ } }; walk(repo); return n }
  beforeAll(() => {
    for (const [p, text] of Object.entries(FILES)) write(repo, p, text)
    warm = fresh(repo)
    index(warm, repo)
  }, 600_000)
  /** Edits the tree, indexes it from the warm cache, and checks the snapshot is the cold one; returns the number of files analysed again. */
  const step = (edit: () => void): number => {
    edit()
    const was = index(warm, repo), cold = fresh(repo)
    const clean = index(cold, repo)
    expect(was.id).toBe(clean.id)
    expect(dump(warm, was.id)).toBe(dump(cold, clean.id))
    return was.analysed
  }

  // The steps edit one tree after another and never return to a tree already indexed, so each is measured against the snapshot before it.
  it('FR9150 FR9153 a module nothing imports is the only file analysed, added or deleted, in a new directory or a new package', () => {
    expect(step(() => write(repo, 'zz/new.py', 'def added():\n    return 1\n'))).toBe(1)
    expect(step(() => write(repo, 'other2.py', 'from other import other\n\n\ndef again():\n    return other()\n'))).toBe(1)
    expect(step(() => remove(repo, 'lone/solo.py'))).toBe(0)
    expect(step(() => write(repo, 'lone/__init__.py', ''))).toBe(1)
    expect(step(() => remove(repo, 'zz/new.py'))).toBe(0)
  }, 900_000)

  it('FR9151 FR9153 a module an import now finds, or no longer finds, re-analyses its importers alone', () => {
    // `import json` finds the standard library until the importer's own directory has a json.py; an import that named nothing finds a module.
    expect(step(() => write(repo, 'app/json.py', 'def dumps(x):\n    return str(x)\n'))).toBe(2)
    expect(step(() => write(repo, 'latens/mod.py', 'def go():\n    return 1\n'))).toBe(2)
    expect(step(() => remove(repo, 'app/json.py'))).toBe(1)
    // `from . import helper` names the module helper.py until a package of that name exists.
    expect(step(() => write(repo, 'app/helper/__init__.py', 'def h(x):\n    return x + 1\n'))).toBe(2)
    expect(step(() => remove(repo, 'latens/mod.py'))).toBe(1)
  }, 900_000)

  it('FR9152 FR9153 a package __init__ and a namespace package re-analyse the files that import through them', () => {
    // `ns` has no __init__.py, so it is a namespace package: giving it one is a change for `import ns.leaf`; a sibling module is not.
    expect(step(() => write(repo, 'ns/__init__.py', ''))).toBe(2)
    expect(step(() => write(repo, 'ns/leaf2.py', 'def go2():\n    return 2\n'))).toBe(1)
    expect(step(() => remove(repo, 'ns/__init__.py'))).toBe(1)
    // `ns/leaf.py` is the module main imports.
    expect(step(() => remove(repo, 'ns/leaf.py'))).toBe(1)
  }, 900_000)

  it('FR9154 FR9155 a module root that appears in the repository re-analyses the files that name it; a source folder or a Pulumi import re-analyses all', () => {
    // `absentlib` is no repository module until some directory is called that: a call on it is then another kind of unresolved.
    expect(step(() => write(repo, 'vendor/absentlib/x.py', 'def y():\n    return 1\n'))).toBe(2)
    // The first file under src/ makes src a source folder, which changes every absolute import's search; the second does not, nor does the first's removal, until none is left.
    expect(step(() => write(repo, 'src/s.py', 'def s():\n    return 1\n'))).toBeGreaterThanOrEqual(all())
    expect(step(() => write(repo, 'src/s2.py', 'def s2():\n    return 1\n'))).toBe(1)
    expect(step(() => remove(repo, 'vendor/absentlib/x.py'))).toBe(1)
    expect(step(() => remove(repo, 'src/s.py'))).toBe(0)
    expect(step(() => write(repo, 'docs/extra.py', 'def extra():\n    return 1\n'))).toBe(1)
    expect(step(() => remove(repo, 'src/s2.py'))).toBeGreaterThanOrEqual(all())
    // The first file that imports Pulumi turns its rules on for every file, and the last one's removal turns them off.
    const pulumi = 'import pulumi_aws as aws\n\nbucket = aws.s3.Bucket("b")\n'
    expect(step(() => write(repo, 'infra.py', pulumi))).toBeGreaterThanOrEqual(all())
    expect(step(() => write(repo, 'infra2.py', pulumi))).toBe(1)
    expect(step(() => remove(repo, 'infra.py'))).toBe(0)
    expect(step(() => write(repo, 'docs/extra2.py', 'def extra2():\n    return 1\n'))).toBe(1)
    expect(step(() => remove(repo, 'infra2.py'))).toBeGreaterThanOrEqual(all())
  }, 900_000)
})
