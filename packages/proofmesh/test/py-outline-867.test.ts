import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #867 and #868, FR9280 to FR9284 and FR9286 (FR9285: the entries and the changelog line): a Python file is keyed by what an importer can observe of the
// files it imports, and a patch keeps the rows of a re-analysed file whose facts come back unchanged, workspace symbols (endpoints) included, and
// reads the environment variables of every path with the bytes of one that read any (FR9284: each step's dump holds envs/b's reads).
// Each step indexes the edited tree from the warm data directory and from a cold one: the same id and the same normalized dump prove the reused facts.
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
const CORE = '"""Core."""\nimport functools\nfrom typing import List\n\n\ndef plain(x):\n    return x + 1\n\n\ndef typed(x: int) -> int:\n    return x + 1\n\n\nclass Box:\n    def __init__(self) -> None:\n        self.size = 1\n\n    def area(self) -> int:\n        return self.size\n\n\nclass Other:\n    def __init__(this) -> None:\n        this.size = 1\n\n    def grow(me, by: int) -> None:\n        alias = me\n        alias.extra = by\n\n    def poke(me) -> None:\n        setattr(me, "flag", 1)\n\n    @staticmethod\n    def make(target: Box) -> int:\n        target.size = 2\n        return 1\n\n\n@functools.lru_cache\ndef cached(x: int) -> int:\n    return x\n\n\nNAMES = []  # type: List[str]\n'
const FILES: Record<string, string> = {
  'pyproject.toml': '[project]\nname = "fx"\n',
  'lib/__init__.py': '',
  'lib/core.py': CORE,
  'app/__init__.py': '',
  'app/api.py': 'from fastapi import FastAPI\nfrom lib.core import NAMES, Box, plain, typed\n\napp = FastAPI()\n\n\n@app.get("/items")\ndef items():\n    return plain(1) + typed(2) + Box().area() + len(NAMES)\n',
  // It names Other and cached: a definition no other file names is not observed at all (#1166).
  'app/other.py': 'from lib.core import Other, cached, typed\n\n\ndef other():\n    return typed(3) + cached(1), Other\n',
  'solo.py': 'def solo():\n    return 1\n',
  // Two paths with the same bytes share their evidence, filed under one of them (#842); each reads the variable.
  'envs/a/config.py': 'import os\n\n\ndef per_user():\n    return os.getenv("ITEMS_PER_USER")\n',
  'envs/b/config.py': 'import os\n\n\ndef per_user():\n    return os.getenv("ITEMS_PER_USER")\n',
}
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
  return {
    id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!,
    patched: r.stderr.includes('"msg":"patching snapshot"') && !r.stderr.includes('"msg":"snapshot not patched; building it whole"'),
    why: /snapshot built whole: (.*)/.exec(r.stdout)?.[1],
    analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : -1,
  }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#867 #868 a Python edit re-analyses the importers only when they can observe it, and patches', () => {
  const repo = tmpDir('pm-pyoutline-')
  let warm = ''
  let core = CORE, last = ''
  beforeAll(() => {
    for (const [p, text] of Object.entries(FILES)) write(repo, p, text)
    warm = fresh(repo)
    index(warm, repo)
  }, 600_000)
  /** Rewrites lib/core.py, indexes warm and cold, and checks both seal the same snapshot; returns how many files the warm index analysed and whether it patched. */
  const step = (edit: (text: string) => string) => {
    core = edit(core)
    write(repo, 'lib/core.py', core)
    const was = index(warm, repo), cold = fresh(repo), clean = index(cold, repo)
    expect(was.id).toBe(clean.id)
    last = dump(warm, was.id)
    expect(last).toBe(dump(cold, clean.id))
    return { analysed: was.analysed, patched: was.patched, why: was.why }
  }
  const ALONE = { analysed: 1, patched: true, why: undefined }
  // lib/core.py and the two modules that import it.
  const IMPORTERS = { analysed: 3, patched: true, why: undefined }

  // The steps edit one tree after another and never return to one already indexed.
  it('FR9280 a comment or blank lines, at the end or above every declaration (moving them all), re-analyse the module alone', () => {
    expect(step((t) => `${t}\n# probe\n`)).toEqual(ALONE)
    expect(step((t) => `# top\n\n\n${t}`)).toEqual(ALONE)
    expect(step((t) => t.replace('    return x + 1\n\n\ndef typed', '    # why\n    return x + 1\n\n\ndef typed'))).toEqual(ALONE)
  }, 900_000)

  it('FR9281 a body edit in a function with a written return type that assigns no attribute of self or cls re-analyses the module alone', () => {
    expect(step((t) => t.replace('def typed(x: int) -> int:\n    return x + 1', 'def typed(x: int) -> int:\n    return x + 2'))).toEqual(ALONE)
    expect(step((t) => t.replace('        return self.size', '        return self.size * 2'))).toEqual(ALONE)
  }, 900_000)

  it('FR9282 a body Pyright infers from (no return type, or an attribute assigned) and a type comment re-analyse the importers', () => {
    expect(step((t) => t.replace('    return x + 1\n\n\ndef typed', '    return str(x)\n\n\ndef typed'))).toEqual(IMPORTERS)
    expect(step((t) => t.replace('self.size = 1', 'self.size = "1"'))).toEqual(IMPORTERS)
    expect(step((t) => t.replace('# type: List[str]', '# type: List[int]'))).toEqual(IMPORTERS)
  }, 900_000)

  it('FR9283 a signature edit re-analyses the importers and patches, though the one declaring an endpoint has the facts it had (#868)', () => {
    expect(step((t) => t.replace('def typed(x: int) -> int:', 'def typed(x: int, y: int = 0) -> int:'))).toEqual(IMPORTERS)
    expect(step((t) => t.replace('def area(self) -> int:', 'def area(self, scale: int = 1) -> int:'))).toEqual(IMPORTERS)
  }, 900_000)

  it('FR9286 a method assigning an attribute through its first parameter whatever its name, or a name bound to it, setattr and an unsafe decorator keep the body in the key; a staticmethod does not', () => {
    expect(step((t) => t.replace('this.size = 1', 'this.size = "1"'))).toEqual(IMPORTERS)
    expect(step((t) => t.replace('alias.extra = by', 'alias.extra = str(by)'))).toEqual(IMPORTERS)
    expect(step((t) => t.replace('setattr(me, "flag", 1)', 'setattr(me, "flag", "1")'))).toEqual(IMPORTERS)
    expect(step((t) => t.replace('def cached(x: int) -> int:\n    return x', 'def cached(x: int) -> int:\n    return x + 1'))).toEqual(IMPORTERS)
    expect(step((t) => t.replace('target.size = 2', 'target.size = 3'))).toEqual(ALONE)
  }, 900_000)

  it('FR9284 a patch that re-analyses neither of two paths with the same bytes keeps the environment-variable reads of both', () => {
    expect(step((t) => `${t}\n# again\n`)).toEqual(ALONE)
    // Each path's per_user reads ITEMS_PER_USER, both sited in the evidence the two share.
    expect(last.split('\n').filter((l) => l.startsWith('{"table":"assertion",') && l.includes('"type":"reads_env"'))).toHaveLength(2)
  }, 900_000)
})
