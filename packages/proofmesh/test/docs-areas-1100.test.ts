import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

const put = (repo: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }

describe('FR11060 FR11061 FR11062 proofmesh docs areas', () => {
  it('FR11060 FR11061 lists every area past 1000 and counts a Go import of the module own package as a dependency on its area', () => {
    const repo = tmpDir('pm-docs-areas-'), d = tmpDir(), out = tmpDir('pm-docs-areas-out-')
    put(repo, 'go.mod', 'module example.com/m\n\ngo 1.22\n')
    for (let i = 0; i < 1100; i++) put(repo, `p/d${String(i).padStart(4, '0')}/f.go`, `package d${i}\n\nfunc F${i}() {}\n`)
    put(repo, 'cmd/app/main.go', 'package main\n\nimport "example.com/m/p/d0007"\n\nfunc main() { d0007.F7() }\n')
    put(repo, 'p/d0007/f.go', 'package d0007\n\nfunc F7() {}\n')
    expect(cli(['--data-dir', d, 'init']).status).toBe(0)
    expect(cli(['--data-dir', d, 'repo', 'add', repo]).status).toBe(0)
    const indexed = cli(['--data-dir', d, 'index', repo])
    expect(indexed.status, indexed.stderr).toBe(0)
    const r = cli(['--data-dir', d, 'docs', repo, '--out', out])
    expect(r.status, r.stderr).toBe(0)
    const text = fs.readFileSync(path.join(out, 'architecture.md'), 'utf8')
    expect(text.match(/^- `p\/d\d{4}`: /gm)).toHaveLength(1100)
    expect(text).toContain('- `cmd/app` depends on `p/d0007` through 1 imports site, the first at `cmd/app/main.go:3`')
    expect(text).not.toContain('(inferred)')
    expect(text).not.toContain('stopped at')
  }, 600000)
})
