import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, ROOT, tmpDir } from './helpers.js'

// #1166, FR11430 to FR11433 (FR11434: the version, the entries and the changelog line): a top-level definition no other file spells is left
// out of what an importer observes, so appending one re-analyses its own file alone; an edit importers can see still re-analyses them,
// a Protocol anywhere is read by every file, and an offset another file's facts hold is kept in the key.
// Each step indexes the edited tree from the warm data directory and from a cold one: the same id and the same normalized dump prove the reused facts.
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
// The Python adapter's own version, so a later bump does not break this test.
const PY_VERSION = /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'adapters/syntax/src/python.ts'), 'utf8'))![1]
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], DEBUG)
  expect(r.status, r.stderr).toBe(0)
  const reuse = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  // No line means no file's facts were reused: every file was analysed.
  return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!, analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : 'all' }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

/** A repository indexed once warm; each step edits one file, indexes warm and cold, checks both seal the same snapshot, and returns how many files the warm index analysed. */
function stepper(files: Record<string, string>) {
  const repo = tmpDir('pm-pyunseen-'), text = { ...files }
  let warm = '', last = ''
  const setup = () => { for (const [p, t] of Object.entries(text)) write(repo, p, t); warm = fresh(repo); index(warm, repo) }
  const step = (file: string, edit: (t: string) => string) => {
    text[file] = edit(text[file]!)
    write(repo, file, text[file]!)
    const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
    expect(was.id).toBe(clean.id)
    last = dump(warm, was.id)
    expect(last).toBe(dump(cold, clean.id))
    return was.analysed
  }
  return { setup, step, last: () => last }
}

describe('#1166 a Python definition no other file names re-analyses its own file alone', () => {
  // app/util.py and 60 modules importing helper (mod1 also a class inheriting Base); app/leaf.py and 20 importing leaf, other20 by a star import.
  const files: Record<string, string> = {
    'app/__init__.py': '',
    'app/util.py': 'def helper(x):\n    return x + 1\n\n\nclass Base:\n    def area(self) -> int:\n        return 4\n',
    'app/leaf.py': 'def leaf():\n    return 1\n',
  }
  for (let i = 1; i <= 60; i++) files[`app/mod${i}.py`] = i === 1 ? 'from app.util import Base, helper\n\n\nclass Square(Base):\n    pass\n\n\ndef f1():\n    return helper(1)\n' : `from app.util import helper\n\n\ndef f${i}():\n    return helper(${i})\n`
  for (let i = 1; i <= 20; i++) files[`app/other${i}.py`] = i === 20 ? 'from app.leaf import *\n\n\ndef o20():\n    return leaf() + extra()\n' : `from app.leaf import leaf\n\n\ndef o${i}():\n    return leaf() + ${i}\n`
  const s = stepper(files)
  beforeAll(s.setup, 600_000)

  // The steps edit one tree after another and never return to one already indexed.
  it('FR11430 appending a function no other file names, to a module 60 or 20 files import, re-analyses that module alone', () => {
    expect(s.step('app/util.py', (t) => `${t}\n\ndef probe_new():\n    return 2\n`)).toBe(1)
    expect(s.step('app/leaf.py', (t) => `${t}\n\ndef probe_other():\n    return 2\n`)).toBe(1)
    expect(s.last()).toContain(`"adapter_version":"${PY_VERSION}"`)
  }, 900_000)

  it('FR11432 a Protocol added to a file no implementer imports re-analyses every file, so the implementer gets its implements edge', () => {
    expect(s.step('app/leaf.py', (t) => `from typing import Protocol\n\n\n${t}\n\nclass HasArea(Protocol):\n    def area(self) -> int: ...\n`)).toBe('all')
    expect(s.last().split('\n').some((l) => l.includes('"type":"implements"') && l.includes('"site_path":"app/mod1.py"'))).toBe(true)
  }, 900_000)

  it('FR11433 a definition no other file names, inserted above a class whose method another file inherits, re-analyses its module alone', () => {
    expect(s.step('app/util.py', (t) => `def probe_top():\n    return 0\n\n\n${t}`)).toBe(1)
  }, 900_000)

  it('FR11431 a signature change, a name a star importer uses, and a rename re-analyse the importers', () => {
    expect(s.step('app/util.py', (t) => t.replace('def helper(x):', 'def helper(x, y=0):'))).toBe(61)
    expect(s.step('app/leaf.py', (t) => `${t}\n\ndef extra():\n    return 3\n`)).toBe(21)
    expect(s.step('app/util.py', (t) => t.replace('def helper(', 'def helper2('))).toBe(61)
  }, 900_000)
})

describe('#1166 a Pulumi resource another file reads keeps its offset in the key', () => {
  const s = stepper({
    'infra/__init__.py': '',
    'infra/storage.py': 'import pulumi_aws as aws\n\nbucket = aws.s3.Bucket("logs")\n',
    'infra/main.py': 'import pulumi_aws as aws\nfrom infra.storage import bucket\n\nobj = aws.s3.BucketObject("o", bucket=bucket.id)\n',
  })
  beforeAll(s.setup, 600_000)

  it('FR11433 blank lines above a resource re-analyse the file that reads it, whose reference names the resource by its offset', () => {
    expect(s.step('infra/storage.py', (t) => `\n\n${t}`)).toBe(2)
    expect(s.last().split('\n').some((l) => l.includes('"type":"references","origin":"framework_adapter"') && l.includes('"site_path":"infra/main.py"'))).toBe(true)
  }, 900_000)
})
