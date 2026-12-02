import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, indexedDataDir, tmpDir, withSnapshot } from './helpers.js'

// #771 FR8214 (the entries and the changelog line): packages whose tsconfig extends a base with `${configDir}` paths share programs, each
// file resolves as its own configuration says, and reading members by name never makes the load fail.
type Files = Record<string, string | object>
function repo(files: Files): string {
  const r = tmpDir('pm-config-dir-')
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r, f)), { recursive: true })
    fs.writeFileSync(path.join(r, f), typeof body === 'string' ? body : JSON.stringify(body))
  }
  return r
}
const ROOT: Files = { 'package.json': { name: 'root', private: true, workspaces: ['packages/*'] } }
// The base maps a name under each configuration's own directory: after extends, no two configurations have equal paths.
const BASE = { compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', noEmit: true, paths: { react: ['${configDir}/node_modules/@types/react'] } } }
const EXTENDS = (compilerOptions: object = {}) => ({ extends: '../../tsconfig.base.json', compilerOptions, include: ['src'] })
const calls = (dataDir: string) => withSnapshot(dataDir, (db) => db.prepare("select s.qualified_name as caller, a.resolution, a.origin, t.qualified_name as target from assertion a join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id where a.type = 'calls' order by 1, 4").all() as Array<{ caller: string; resolution: string; origin: string; target: string | null }>)

describe('#771 configurations that differ only in their paths share a program', () => {
  it('FR8210 packages extending a base with ${configDir} paths share one program and resolve calls into each other by member name', async () => {
    const r = repo({
      ...ROOT, 'tsconfig.base.json': BASE,
      'packages/a/package.json': { name: '@corp/a', main: 'src/index.ts' }, 'packages/a/tsconfig.json': EXTENDS(),
      'packages/a/src/index.ts': "import { fromB } from '@corp/b'\nexport const fromA = (): number => fromB() + 1\n",
      // A script: its function is global to the program that holds it, which only a shared program shows.
      'packages/a/src/globals.ts': 'function sharedHelper(): number { return 1 }\n',
      'packages/b/package.json': { name: '@corp/b', main: 'src/index.ts' }, 'packages/b/tsconfig.json': EXTENDS(),
      'packages/b/src/index.ts': "import { fromA } from '@corp/a'\nexport const fromB = (): number => (Math.random() > 2 ? fromA() : 0)\nexport const viaB = () => sharedHelper()\n",
    })
    const rows = calls((await indexedDataDir(r)).dataDir)
    expect(rows.find((c) => c.caller.endsWith(':fromA'))).toMatchObject({ resolution: 'resolved', target: 'packages/b/src/index:fromB' })
    expect(rows.find((c) => c.caller.endsWith(':fromB') && c.target !== null && c.target.endsWith(':fromA'))).toMatchObject({ resolution: 'resolved' })
    expect(rows.find((c) => c.caller.endsWith(':viaB'))).toMatchObject({ resolution: 'resolved', target: 'packages/a/src/globals:sharedHelper' })
  }, 120000)

  it('FR8211 each file of a shared program resolves an alias with the paths of its own configuration', async () => {
    const alias = (dir: string) => ({ extends: '../../tsconfig.base.json', compilerOptions: { paths: { '#lib': [`./src/${dir}`] } }, include: ['src'] })
    const r = repo({
      ...ROOT, 'tsconfig.base.json': BASE,
      'packages/a/package.json': { name: '@corp/a' }, 'packages/a/tsconfig.json': alias('liba'),
      'packages/a/src/liba.ts': 'export function lib(): number { return 1 }\n',
      'packages/a/src/use.ts': "import { lib } from '#lib'\nexport const useA = () => lib()\n",
      'packages/b/package.json': { name: '@corp/b' }, 'packages/b/tsconfig.json': alias('libb'),
      'packages/b/src/libb.ts': 'export function lib(): number { return 2 }\n',
      'packages/b/src/use.ts': "import { lib } from '#lib'\nexport const useB = () => lib()\n",
    })
    const rows = calls((await indexedDataDir(r)).dataDir)
    expect(rows.find((c) => c.caller.endsWith(':useA'))).toMatchObject({ resolution: 'resolved', target: 'packages/a/src/liba:lib' })
    expect(rows.find((c) => c.caller.endsWith(':useB'))).toMatchObject({ resolution: 'resolved', target: 'packages/b/src/libb:lib' })
  }, 120000)

  it('FR8212 past the member reads the workspace allows, the programs built last read no members: those calls stay unresolved, every other call still resolves', async () => {
    // A large member, and eight small packages whose options differ (each its own program), each reaching all of it by name.
    const big: Files = { 'packages/big/package.json': { name: '@corp/big', main: 'src/index.ts' }, 'packages/big/tsconfig.json': EXTENDS() }
    for (let f = 0; f < 80; f++) big[`packages/big/src/f${f}.ts`] = `export function big${f}(): number { return ${f} }\n`
    big['packages/big/src/index.ts'] = Array.from({ length: 80 }, (_, f) => `export * from './f${f}'\n`).join('')
    const small: Files = {}
    for (let s = 1; s <= 8; s++) {
      small[`packages/s${s}/package.json`] = { name: `@corp/s${s}` }
      small[`packages/s${s}/tsconfig.json`] = EXTENDS({ target: `es${2014 + s}` })
      small[`packages/s${s}/src/local.ts`] = `export function local${s}(): number { return ${s} }\n`
      small[`packages/s${s}/src/use.ts`] = `import { big0 } from '@corp/big'\nimport { local${s} } from './local'\nexport const member${s} = () => big0()\nexport const own${s} = () => local${s}()\n`
    }
    const rows = calls((await indexedDataDir(repo({ ...ROOT, 'tsconfig.base.json': BASE, ...big, ...small }))).dataDir)
    const member = (s: number) => rows.find((c) => c.caller === `packages/s${s}/src/use:member${s}`)
    expect(member(1)).toMatchObject({ resolution: 'resolved', target: 'packages/big/src/f0:big0' })
    expect(member(8)).toMatchObject({ resolution: 'unresolved' })
    for (let s = 1; s <= 8; s++) expect(rows.find((c) => c.caller === `packages/s${s}/src/use:own${s}`)).toMatchObject({ resolution: 'resolved', origin: 'semantic_resolver', target: `packages/s${s}/src/local:local${s}` })
  }, 120000)

  it('FR8213 a file that reaches more than 1000 files is keyed by every outline it reaches: a body edit re-analyses its own file alone, a signature edit what reaches it, as a clean index', () => {
    // A chain f0 -> f1 -> ... -> f1009: f0 reaches 1010 files and names only make1.
    const files: Files = { 'package.json': { name: 'chain' }, 'tsconfig.json': { compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', noEmit: true } } }
    for (let f = 0; f < 1010; f++) files[`src/f${f}.ts`] = `${f < 1009 ? `import { make${f + 1} } from './f${f + 1}'\n` : ''}export function make${f}(n: number): number { return ${f < 1009 ? `make${f + 1}(n)` : 'n'} + 1 }\n`
    const r = repo(files)
    const index = (data: string) => {
      const out = cli(['--data-dir', data, 'index', r])
      expect(out.status, out.stderr).toBe(0)
      const reuse = /reused the facts of (\d+) of (\d+) files/.exec(out.stdout)
      return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(out.stdout)![1]!, analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : -1 }
    }
    const fresh = () => { const c = tmpDir(); for (const args of [['init'], ['repo', 'add', r]]) expect(cli(['--data-dir', c, ...args]).status).toBe(0); return c }
    const d = fresh()
    index(d)
    const edit = (p: string, from: string, to: string) => fs.writeFileSync(path.join(r, p), fs.readFileSync(path.join(r, p), 'utf8').replace(from, to))
    edit('src/f1000.ts', '+ 1 }', '+ 2 }')
    let warm = index(d)
    expect(warm.analysed).toBe(1)
    expect(warm.id).toBe(index(fresh()).id)
    // f1009 is named only by f1008, yet f0 reaches it through more than 1000 files: f0 is analysed again too.
    edit('src/f1009.ts', 'make1009(n: number)', 'make1009(n: number, m = 0)')
    warm = index(d)
    expect(warm.analysed).toBeGreaterThan(2)
    expect(warm.id).toBe(index(fresh()).id)
  }, 600000)
})
