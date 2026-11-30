import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT, tmpDir } from './helpers.js'

// The description-to-code class of the parity benchmark (#248): the items, the leak check, and the runner on a project-authored fixture
// that holds every target as a stub, with no comparator installed. The full run is `sh bench/parity/run.sh --class description-to-code`.
const BENCH = path.join(ROOT, 'bench/parity')
const { items, sample } = await import(path.join(BENCH, 'description-items.mjs'))
const { leaks, stem } = await import(path.join(BENCH, 'description-leak.mjs'))
type Item = { id: string; description: string; truth: Array<[string, string]> }

/** A fixture with each item's targets as empty stubs: a name with a dot is a method of its class, any other a class when capitalised. */
function stubFixture(): string {
  const dir = fs.realpathSync(tmpDir('pm-description-fixture-'))
  const byFile = new Map<string, Set<string>>()
  for (const it of items as Item[]) for (const [file, q] of it.truth) byFile.set(file, (byFile.get(file) ?? new Set()).add(q))
  for (const [file, names] of byFile) {
    const classes = new Map<string, string[]>(), plain: string[] = []
    for (const q of names) {
      const [head, member] = q.split('.')
      if (member) classes.set(head!, [...(classes.get(head!) ?? []), member])
      else if (/^[A-Z]/.test(head!)) classes.set(head!, classes.get(head!) ?? [])
      else plain.push(head!)
    }
    const text = [...classes].map(([c, ms]) => `export class ${c} {\n${ms.map((m) => `  ${m}() {}\n`).join('')}}\n`).join('') + plain.map((f) => `export function ${f}() {}\n`).join('')
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "compilerOptions": { "target": "es2020", "module": "commonjs", "strict": false, "noEmit": true }, "include": ["src"] }\n')
  fs.writeFileSync(path.join(dir, 'PROVENANCE'), 'Project-authored for the description-to-code test.\nCommit: test-fixture\n')
  execFileSync('git', ['-C', dir, 'init', '-q'])
  execFileSync('git', ['-C', dir, 'add', '-A'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', 'fixture'])
  return dir
}

describe('FR2200 to FR2204 the description-to-code class of the parity benchmark', () => {
  it('FR2200 holds at least 40 items with unique ids, each with a description and a truth set of fixture files, and a fixed sample of ten for the owner', () => {
    expect(items.length).toBeGreaterThanOrEqual(40)
    expect(new Set((items as Item[]).map((i) => i.id)).size).toBe(items.length)
    for (const it of items as Item[]) {
      expect(it.description.length, it.id).toBeGreaterThan(20)
      expect(it.truth.length, it.id).toBeGreaterThan(0)
      for (const [file, q] of it.truth) { expect(file, it.id).toMatch(/^src\/.*\.ts$/); expect(q, it.id).toMatch(/^[A-Za-z0-9_$.]+$/) }
    }
    const a = sample(), b = sample()
    expect(a).toHaveLength(10)
    expect(a.map((i: Item) => i.id)).toEqual(b.map((i: Item) => i.id))
    expect(spawnSync(process.execPath, [path.join(BENCH, 'description.mjs'), '--sample'], { encoding: 'utf8' }).stdout).toContain(a[0].description)
  })

  it('FR2203 rejects a description that shares a stemmed word of four letters or more with a target\'s name, and none of the items does', () => {
    expect(stem('loader')).toBe(stem('loads'))
    expect(stem('creation')).toBe(stem('create'))
    expect(leaks('Turn text into snake style', [['src/util/StringUtils.ts', 'snakeCase']])).toEqual(['snake'])
    expect(leaks('Joins pieces together', [['f.ts', 'OrmUtils.join']])).toEqual(['joins'])
    expect(leaks('Loads the whole set', [['f.ts', 'Loader.load']])).toEqual(['loads'])
    expect(leaks('Dictionary of keys', [['f.ts', 'zipObject']])).toEqual([])
    for (const it of items as Item[]) expect(leaks(it.description, it.truth), it.id).toEqual([])
    const r = spawnSync(process.execPath, [path.join(BENCH, 'description.mjs'), '--leak-only'], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
  })

  it('FR2201 FR2202 FR2204 on a fixture of stubs and with no comparator, scores ProofMesh at 1, 5 and 10, says not_run with a reason for each other tool and gives no verdict', () => {
    const fix = stubFixture(), out = tmpDir('pm-description-out-')
    const bin = tmpDir('pm-description-bin-')
    const r = spawnSync(process.execPath, [path.join(BENCH, 'description.mjs'), '--fixture', fix], { encoding: 'utf8', env: { ...process.env, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', PARITY_TOOLS: bin, PARITY_OUT: out } })
    expect(r.status, r.stderr).toBe(0)
    const md = fs.readFileSync(path.join(out, 'description-to-code.md'), 'utf8')
    expect(md).toBe(r.stdout.replace(/\n$/, '') + '\n')
    expect(md).toContain(`${items.length} items`)
    expect(md).toContain('| | ProofMesh concept search | Codebase-Memory semantic_query | code-graph-rag semantic_search |')
    for (const k of [1, 5, 10]) expect(md).toMatch(new RegExp(`^\\| recall at ${k} \\| \\d+(\\.\\d)? \\| not_run: codebase-memory-mcp is not installed .* \\| not_run: cgr is not installed `, 'm'))
    expect(md).toMatch(/^\| bytes per answer \(median\) \| [\d,]+ \| not_run \| not_run \|$/m)
    expect(md).toMatch(/^\| ms per question \(median\) \| [\d.]+ \| not_run \| not_run \|$/m)
    expect(md).toContain('Verdict against the 10-point bar: undecided: no alternative ran.')
    const json = JSON.parse(fs.readFileSync(path.join(out, 'description-to-code.json'), 'utf8'))
    expect(json.items).toHaveLength(items.length)
    expect(json.tools.cbm.not_run).toContain('not installed')
    expect(json.items[0].results['ProofMesh concept search']).toHaveProperty('bytes')
  }, 120_000)

  it('FR2200 the runner refuses a fixture that lacks a target symbol, naming the item', () => {
    const fix = fs.realpathSync(tmpDir('pm-description-bare-'))
    fs.mkdirSync(path.join(fix, 'src'))
    fs.writeFileSync(path.join(fix, 'src/a.ts'), 'export function a() {}\n')
    fs.writeFileSync(path.join(fix, 'PROVENANCE'), 'Commit: test-fixture\n')
    fs.writeFileSync(path.join(fix, 'tsconfig.json'), '{ "compilerOptions": { "noEmit": true }, "include": ["src"] }\n')
    execFileSync('git', ['-C', fix, 'init', '-q'])
    execFileSync('git', ['-C', fix, 'add', '-A'])
    execFileSync('git', ['-C', fix, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', 'fixture'])
    const r = spawnSync(process.execPath, [path.join(BENCH, 'description.mjs'), '--fixture', fix], { encoding: 'utf8', env: { ...process.env, PARITY_OUT: tmpDir('pm-description-out-') } })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/^D01: src\/util\/StringUtils:snakeCase is not a symbol of the fixture$/m)
  }, 120_000)
})
