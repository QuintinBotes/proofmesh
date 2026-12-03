import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { LINK_FORMAT_VERSION } from '../src/links/index.js'
import { cli, ROOT, tmpDir } from './helpers.js'

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim()
const DIST = path.join(ROOT, 'packages', 'proofmesh', 'dist', 'cli.mjs')

describe('#906 --version identifies the build', () => {
  it('FR9790 --version prints the version, the commit dist was built from, and the formats the build writes', () => {
    for (const flag of ['--version', '-v']) expect(cli([flag]).stdout).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{7}(\.dirty)?\n$/)
    const lines = cli(['version']).stdout.trim().split('\n')
    expect(lines[0]).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{7}(\.dirty)?$/)
    expect(lines[1]).toMatch(/^build: [0-9a-f]{12}( \(dirty.*\))?$/)
    expect(lines[2]).toContain(`store ${FORMAT_VERSION}`)
    expect(lines[2]).toContain(`link ${LINK_FORMAT_VERSION}`)
  })

  it('FR9793 and FR9794 every engines.node and the documents that state the Node floor say 22.14, and the changelog and traceability record this change', () => {
    for (const p of ['package.json', 'packages/proofmesh/package.json', 'packages/proofmesh-embeddings/package.json']) expect(JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8')).engines.node, p).toBe('>=22.14')
    for (const p of ['README.md', 'COMPATIBILITY.md', 'CONTRIBUTING.md', 'docs/proofmesh/troubleshooting.md']) {
      const text = fs.readFileSync(path.join(ROOT, p), 'utf8')
      expect(text, p).toContain('22.14')
      expect(text, p).not.toMatch(/Node(\.js)? 22\.13 or later|Node(\.js)? 22\.13\+/)
    }
    expect(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')).toContain('FR9790 to FR9794')
    const trace = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8'))
    for (const fr of ['FR9790', 'FR9791', 'FR9792', 'FR9793', 'FR9794']) expect(JSON.stringify(trace)).toContain(`"${fr}"`)
  })

  it('FR9791 a command run from a clone whose dist was built from other source than HEAD warns once on stderr, and says nothing when only other files changed', () => {
    const clone = tmpDir('pm-stale-')
    const pkg = path.join(clone, 'packages', 'proofmesh')
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(pkg, 'src'))
    fs.writeFileSync(path.join(pkg, 'build.mjs'), '')
    fs.writeFileSync(path.join(pkg, 'src', 'a.ts'), 'export const a = 1\n')
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(clone, 'node_modules'))
    fs.symlinkSync(path.join(ROOT, 'packages', 'proofmesh', 'node_modules'), path.join(pkg, 'node_modules'))
    fs.writeFileSync(path.join(clone, '.gitignore'), 'dist\nnode_modules\n')
    git(clone, 'init', '-q')
    git(clone, 'add', '-A')
    git(clone, 'commit', '-q', '-m', 'a')
    const built = git(clone, 'rev-parse', 'HEAD')
    const text = fs.readFileSync(DIST, 'utf8')
    expect(text).toMatch(/commit":"[0-9a-f]{40}/)
    const copy = path.join(pkg, 'dist', 'cli.mjs')
    fs.writeFileSync(copy, text.replace(/(commit":")[0-9a-f]{40}/, `$1${built}`))
    fs.symlinkSync(path.join(ROOT, 'packages', 'proofmesh', 'dist', 'schemas'), path.join(pkg, 'dist', 'schemas'))
    const init = (d: string) => spawnSync(process.execPath, ['--input-type=module', '-e', `import { main } from ${JSON.stringify(copy)}; process.exitCode = await main(['--data-dir', ${JSON.stringify(d)}, 'init'])`], { encoding: 'utf8', env: { ...process.env, PROOFMESH_STALE_CHECK: '1' } })
    expect(init(tmpDir()).stderr).not.toContain('warning')
    fs.writeFileSync(path.join(clone, 'notes.md'), 'x\n')
    git(clone, 'add', '-A')
    git(clone, 'commit', '-q', '-m', 'docs only')
    expect(init(tmpDir()).stderr).not.toContain('warning')
    fs.writeFileSync(path.join(pkg, 'src', 'a.ts'), 'export const a = 2\n')
    git(clone, 'add', '-A')
    git(clone, 'commit', '-q', '-m', 'source')
    const r = init(tmpDir())
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr.match(/warning: dist was built from/g)).toHaveLength(1)
    expect(r.stderr).toContain(built.slice(0, 7))
    expect(r.stderr).toContain(git(clone, 'rev-parse', 'HEAD').slice(0, 7))
  }, 60000)
})
