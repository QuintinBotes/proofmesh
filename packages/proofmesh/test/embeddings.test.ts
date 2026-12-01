import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { check, loadSchema } from '../src/core/schemas.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { runTool } from '../src/query/tools.js'
import { indexedRepo, ROOT, tmpDir, tool } from './helpers.js'

// The optional embeddings extension (#435), exercised at its protocol with a stand-in that ranks by the length of the text: what the core
// does with it (refuse, trust, mark rows, add no relationship) needs no model. The model itself is scored by the parity benchmark
// (`sh bench/parity/run.sh --class description-to-code`).
const FILES = { 'src/a.ts': '/** Adds two numbers. */\nexport function add(a: number, b: number) { return a + b }\nexport function sub(a: number, b: number) { return add(a, -b) }\n', 'tsconfig.json': '{ "compilerOptions": { "strict": false }, "include": ["src"] }\n' }
let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedRepo(FILES)) }, 120000)
const ask = (input: Record<string, unknown> = {}) => tool(d, 'search_concepts', { text: 'add numbers', envelope: 'full', mode: 'semantic', ...input })
const standIn = (body: string) => { const f = path.join(tmpDir('pm-embeddings-'), 'index.mjs'); fs.writeFileSync(f, body); return f }
const install = (file: string) => { const c = Catalog.open(d); try { c.addExtension('embeddings', file, 'test') } finally { c.close() } }
const remove = (file: string) => { const c = Catalog.open(d); try { c.removeExtension('embeddings', file) } finally { c.close() } }

describe('FR3241, FR3242 and FR2402 to FR2404 optional local embedding search as an extension (#435)', () => {
  it('FR3241 the core package holds no model and no heavy dependency, and the extension is a package of its own', () => {
    const core = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages/proofmesh/package.json'), 'utf8'))
    expect(Object.keys({ ...core.dependencies, ...core.devDependencies }).filter((n) => /onnx|transformers|tensorflow|torch|tokenizers/.test(n))).toEqual([])
    const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages/proofmesh-embeddings/package.json'), 'utf8'))
    expect(Object.keys(ext.dependencies)).toEqual(['@huggingface/tokenizers', 'onnxruntime-node'])
  })

  it('FR3241 mode semantic is refused, naming the install command, while the extension is not installed; the default mode is unchanged', () => {
    expect(() => ask()).toThrow(/embeddings extension, which is not installed: proofmesh extension add .*--adapter embeddings/)
    expect(tool(d, 'search_concepts', { text: 'add numbers', envelope: 'full' }).data.symbols).toBeTruthy()
  })

  it('FR3242 FR2402 with the extension installed, rows are ranked by it, marked ranked_by embedding, and carry no relationship', () => {
    const file = standIn(`
      import fs from 'node:fs'
      const [, , cmd] = process.argv
      if (cmd !== 'rank') process.exit(0)
      const { docs, limit } = JSON.parse(fs.readFileSync(0, 'utf8'))
      process.stdout.write(JSON.stringify(docs.map((x) => ({ id: x.id, score: 1 / x.text.length, text: x.text })).sort((a, b) => b.score - a.score).slice(0, limit).map(({ id, score }) => ({ id, score }))))
    `)
    install(file)
    try {
      const r = ask({ limits: { max_rows: 3 } })
      const symbols = r.data.symbols as Array<Record<string, unknown>>
      expect(symbols).toHaveLength(3)
      for (const s of symbols) { expect(s.ranked_by).toBe('embedding'); expect(Object.keys(s).filter((k) => /relationship|calls|edge|via/.test(k))).toEqual([]) }
      expect(r.data.files).toEqual([])
      expect(check('tools/search_concepts.data.schema.json', r.data)).toBeUndefined()
      expect((r.limitations ?? []).join(' ')).toContain('No relationship is inferred from it')
      expect(runTool(d, 'search_concepts', { text: 'add numbers', mode: 'semantic', envelope: 'lean', limits: { max_rows: 3 } }).text).toContain('ranked=embedding')
      // The text the extension is given is the kind, name, file, signature and doc comment: the doc comment of `add` is in it.
      const seen = standIn(`import fs from 'node:fs'\nif (process.argv[2] === 'rank') { const { docs } = JSON.parse(fs.readFileSync(0, 'utf8')); process.stdout.write(JSON.stringify(docs.filter((x) => x.text.includes('Adds two numbers') && x.text.includes('function add') && x.text.includes('(a: number')).map((x) => ({ id: x.id, score: 1 })))) }`)
      remove(file); install(seen)
      expect((ask().data.symbols as unknown[]).length).toBe(1)
      remove(seen)
    } finally { remove(file) }
  })

  it('FR2403 a changed extension file is refused until it is added again, and a failing one says why', () => {
    const file = standIn('process.stdout.write("[]")\n')
    install(file)
    try {
      fs.appendFileSync(file, '// edited\n')
      expect(() => ask()).toThrow(/changed since it was installed/)
      install(file)
      fs.writeFileSync(file, 'console.error("no model")\nprocess.exit(1)\n')
      install(file)
      expect(() => ask()).toThrow(/the embeddings extension failed: no model/)
    } finally { remove(file) }
  })

  it('FR2404 the semantic mode is declared by the input schema (tool-profiles.test.ts holds the core tools/list to 20,000 bytes with it)', () => {
    const schema = loadSchema('tools/search_concepts.input.schema.json') as { properties: { mode: { enum: string[] } } }
    expect(schema.properties.mode.enum).toEqual(['semantic'])
  })
})
