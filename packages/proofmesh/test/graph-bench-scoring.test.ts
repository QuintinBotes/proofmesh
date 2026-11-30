import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ROOT, tmpDir } from './helpers.js'

const lib = () => import(path.join(ROOT, 'bench/graph-bench/lib.mjs'))

it('scores root answers against eligible files and retains all raw predictions', async () => {
  const { makeTruth, scoreAnswer } = await lib()
  const files = ['app/main.ts', 'app/lib.ts', 'app/second.ts', 'test/helper.ts']
  const truth = makeTruth({ files, symbols: [], calls: [], imports: [{ from: files[0], to: files[1] }] })
  const roots = truth.truthFor({ kind: 'roots', scope: 'app/' })
  const answer = new Set(['app/main.ts', 'app/lib.ts', 'app/extra.mjs'])
  expect(scoreAnswer(roots, answer)).toMatchObject({
    hits: 1, recall: 0.5, precision: 0.5, n_answer: 2, extra: ['app/lib.ts'], missed: ['app/second.ts'], out_of_scope: ['app/extra.mjs'],
  })
  expect(answer.size).toBe(3)
})

it('identifies actual uses of destructured module exports and measures a known unused function', async () => {
  const { makeTruth, scoreAnswer } = await lib()
  const repo = tmpDir()
  try {
    fs.mkdirSync(path.join(repo, 'src'))
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'ESNext', target: 'ESNext' }, include: ['src'] }))
    fs.writeFileSync(path.join(repo, 'src/api.ts'), 'export function direct() {}\nexport function renamed() {}\nexport function unused() {}\n')
    const source = [
      "const { direct, renamed: alias } = await import('./api')",
      'direct()',
      'alias()',
      'declare const runtime: any',
      'const { unused } = runtime',
      'unused()',
      "const fake: typeof import('./api') = { direct() {}, renamed() {}, unused() {} }",
      'const { unused: fakeCall } = fake',
      'fakeCall()',
      "const api = await import('./api')",
      'const { direct: again } = api',
      'again()',
      'export {}',
    ]
    fs.writeFileSync(path.join(repo, 'src/main.ts'), source.join('\n'))
    const output = path.join(repo, 'truth.json')
    execFileSync(process.execPath, [path.join(ROOT, 'bench/graph-bench/truth.mjs'), repo, output])
    const parsed = JSON.parse(fs.readFileSync(output, 'utf8'))
    const truth = makeTruth(parsed)
    const calls = parsed.calls.map((c: { callee: string; line: number }) => [truth.tKey(c.callee), c.line])
    expect(calls).toEqual([['src/api.ts::direct', 2], ['src/api.ts::renamed', 3], ['src/api.ts::direct', 12]])
    const dead = truth.truthFor({ kind: 'dead_code', scope: 'src/' })
    expect([...dead.items]).toEqual(['src/api.ts::unused'])
    expect(scoreAnswer(dead, new Set(['src/api.ts::unused']))).toMatchObject({ hits: 1, recall: 1, precision: 1 })
    const empty = truth.truthFor({ kind: 'dead_code', scope: 'src/main.ts' })
    expect(scoreAnswer(empty, new Set())).toMatchObject({ n_truth: 0, recall: null, precision: null, limitation: expect.any(String) })
    expect(scoreAnswer(empty, new Set(['src/main.ts::unknown']))).toMatchObject({ recall: null, precision: 0 })
  } finally { fs.rmSync(repo, { recursive: true, force: true }) }
})

it('FR3035 counts a call through an interface member as reaching the member that implements it, and the hop costs no depth', async () => {
  const { makeTruth } = await lib()
  const sym = (id: string, file: string, qname: string, kind = 'method') => ({ id, file, name: qname.split('.').pop(), qname, kind })
  const symbols = [
    sym('target', 'u.ts', 'camel', 'function'), sym('iface', 'i.ts', 'I', 'interface'), sym('ifaceCol', 'i.ts', 'I.col'),
    sym('impl', 'd.ts', 'D', 'class'), sym('implCol', 'd.ts', 'D.col'), sym('user', 'm.ts', 'M.use'), sym('top', 'm.ts', 'M.top'),
  ]
  const call = (caller: string, callee: string) => ({ caller, callee, file: 'x.ts', line: 1 })
  const truth = makeTruth({
    files: ['u.ts', 'i.ts', 'd.ts', 'm.ts'], symbols, refs: [], imports: [],
    heritage: [{ from: 'impl', to: 'iface', kind: 'implements' }],
    calls: [call('implCol', 'target'), call('user', 'ifaceCol'), call('top', 'user')],
  })
  const q = { kind: 'transitive_callers', target: { file: 'u.ts', qname: 'camel' } }
  expect([...truth.truthFor({ ...q, depth: 1 }).items].sort()).toEqual(['d.ts::col', 'i.ts::col'])
  expect([...truth.truthFor({ ...q, depth: 2 }).items].sort()).toEqual(['d.ts::col', 'i.ts::col', 'm.ts::use'])
  expect([...truth.truthFor({ ...q, depth: 3 }).items].sort()).toEqual(['d.ts::col', 'i.ts::col', 'm.ts::top', 'm.ts::use'])
})
