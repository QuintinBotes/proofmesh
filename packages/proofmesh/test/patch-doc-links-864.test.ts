import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #864 FR9220 to FR9223, FR9224 (the entries and the changelog line): a patch writes again only the doc links and comment references whose rows could differ, and still seals the snapshot a clean index of the same tree does.
// Each step edits a Python repository whose README and docstrings name its symbols, patches the index, and compares the normalized dump with a cold index of the same tree.
const FILES: Record<string, string> = {
  'pyproject.toml': '[project]\nname = "fx"\n',
  'README.md': 'Call `mathx.add`, build a `Widget` and read [the source](mathx.py).\n',
  'mathx.py': 'def add(a, b):\n    return a + b\n',
  'widgets.py': 'class Widget:\n    """A widget that uses `mathx.add` and `Widget.render`."""\n\n    def render(self):\n        return 1\n',
}
const write = (repo: string, p: string, text: string) => fs.writeFileSync(path.join(repo, p), text)
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!, why: r.stderr.split('\n').filter((l) => l.includes('not patched')).join(' '), left: Number(/"msg":"patch left doc links as they were","left":(\d+),"written":(\d+)/.exec(r.stderr)?.[1] ?? -1), written: Number(/"msg":"patch left doc links as they were","left":(\d+),"written":(\d+)/.exec(r.stderr)?.[2] ?? -1), patched: r.stderr.includes('"msg":"patching snapshot"') && !r.stderr.includes('"msg":"snapshot not patched; building it whole"') }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#864 a patch keeps the doc links nothing re-analysed changed', () => {
  const repo = tmpDir('pm-864-')
  for (const [p, text] of Object.entries(FILES)) write(repo, p, text)
  const d = fresh(repo)
  const step = (what: string) => {
    const warm = index(d, repo), cold = fresh(repo), clean = index(cold, repo)
    expect(warm.patched, what + ' ' + warm.why).toBe(true)
    expect(warm.id, what).toBe(clean.id)
    const text = dump(d, warm.id)
    expect(text, what).toBe(dump(cold, clean.id))
    return { text, left: warm.left, written: warm.written }
  }
  it('FR9220 FR9223 an added file whose docstring names existing symbols writes its own reference alone and leaves every other doc link as a clean index has it', () => {
    index(d, repo)
    write(repo, 'extra.py', 'def extra():\n    """Calls `mathx.add`."""\n    return 1\n')
    const added = step('added')
    expect(added.text).toContain('extra')
    // Of the README's three links and the two references of the docstring, only the new file's own reference is written.
    expect(added.left).toBeGreaterThanOrEqual(5)
    expect(added.written).toBe(1)
  }, 240000)

  it('FR9221 a class declared again in an added file makes the README name of it ambiguous, a third one adds a candidate, and deleting them makes it resolve again', () => {
    write(repo, 'dup.py', 'class Widget:\n    pass\n')
    step('ambiguous')
    // A third class of the name changes the candidates of a link whose row keeps its id.
    write(repo, 'dup2.py', 'class Widget:\n    pass\n')
    step('one more candidate')
    // Deleting it alone returns to the snapshot of the tree before it, which the index reuses; another new file keeps this a patch.
    fs.rmSync(path.join(repo, 'dup.py'))
    fs.rmSync(path.join(repo, 'dup2.py'))
    write(repo, 'other.py', 'def other():\n    return 1\n')
    step('resolved again')
  }, 240000)

  it('FR9222 an edited docstring and an edited body each patch to the snapshot a clean index seals', () => {
    write(repo, 'widgets.py', FILES['widgets.py']!.replace('A widget that', 'A small widget that'))
    step('docstring edited')
    write(repo, 'widgets.py', FILES['widgets.py']!.replace('A widget that', 'A small widget that').replace('return 1', 'return 2'))
    step('body edited')
  }, 240000)
})
