import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdapterProcess, PROTOCOL_VERSION, typescriptAdapterPath } from '../src/indexer/adapter-host.js'
import { tmpDir } from './helpers.js'

// #687: a file the index neither analyses nor indexes again is parsed with the bodies no other file can see read as blanks (FR11173 to FR11176).
const FILES: Record<string, string> = {
  'tsconfig.json': '{"compilerOptions":{"strict":false,"experimentalDecorators":true}}\n',
  'shapes.ts': 'export interface A { name: string; a: number }\nexport interface B { name: string; b: number }\n',
  // Blank: an annotated function, method and arrow, a setter, a constructor of a class whose properties are typed.
  'lib.ts': [
    "import { A, B } from './shapes'",
    'export function size(v: A | B): number { function inner(x: number): number { return x + 1 } return inner(v.name.length) }',
    'export class Store { items: A[] = []; constructor(seed: A[]) { this.items = seed.slice() } add(v: A): Store { this.items.push(v); return this } set first(v: A) { this.items[0] = v } }',
    'export const twice = (n: number): number => { const m = n * 2; return m + 0 }',
    // Whole: inferred return type, a first `return x`, `import()` and `import.meta`, an untyped property the constructor types.
    'export function inferred(v: A) { return v.a + 1 }',
    'export function same(v: A): A { const out = v; return out }',
    "export async function later(): Promise<unknown> { return import('./shapes') }",
    'export function where(): string { return String(import.meta) }',
    'export class Loose { value; constructor() { this.value = 1 } }',
  ].join('\n') + '\n',
  // Whole: a route site, a router a factory returns, a GraphQL root, a VS Code action's `super({ id })`.
  'server.ts': [
    "import express from 'express'",
    "import { size, Store, twice } from './lib'",
    'const router = express.Router()',
    "export function makeRouter(): express.Router { router.get('/size', (_req, res) => res.send(String(size({ name: 'x', a: 1 })))); return router }",
    // expressReceiver follows a first `return x` only: wrap's body may be blank, held's may not.
    'export function wrap(): express.Router { return makeRouter() }',
    'export function held(): express.Router { const r = makeRouter(); return r }',
    "export function api(): unknown { const resolvers = { Query: { count(): number { return twice(2) } } }; return resolvers }",
    "class Action2 { constructor(public desc: { id: string }) {} }",
    "export class Save extends Action2 { constructor() { super({ id: 'save' }) } run(): number { return new Store([]).items.length } }",
    'const app = express()',
    "app.use('/api', held())",
  ].join('\n') + '\n',
  'main.ts': "import { Save } from './server'\nimport { inferred, same, Store } from './lib'\nexport const run = () => [new Save().run(), inferred({ name: 'n', a: 1 }), same({ name: 'n', a: 2 }).a, new Store([]).add({ name: 'm', a: 3 })]\ndeclare function registerAction2(action: unknown): void\nregisterAction2(Save)\n",
}
const SOURCES = Object.keys(FILES).filter((p) => p.endsWith('.ts')).sort()
const tree = (files = FILES) => {
  const r = tmpDir('pm-blank-')
  for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(r, p)), { recursive: true }); fs.writeFileSync(path.join(r, p), text) }
  return r
}
const filesOf = (repo: string) => fs.readdirSync(repo, { recursive: true }).map(String).filter((p) => fs.statSync(path.join(repo, p)).isFile()).sort()
  .map((p) => ({ path: p, content_hash: createHash('sha256').update(fs.readFileSync(path.join(repo, p))).digest('hex'), language: p.endsWith('.ts') ? 'typescript' : p.endsWith('.prisma') ? 'prisma' : 'json' }))
/** What a process answers to initialize and to analyze of the paths given, with the store directory given or none. */
const load = async (repo: string, store: string | undefined, paths = SOURCES) => {
  const a = new AdapterProcess(typescriptAdapterPath())
  try {
    const init = await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: repo, analysis_mode: 'no_execution', files: filesOf(repo), config: {}, ...(store ? { store_directory: store } : {}) })
    return JSON.stringify({ units: init.units, analysis: await a.analyze(paths) })
  } finally { await a.shutdown() }
}
/** The text, braces included, of each body the store may read as blanks: records name no file, so each range is read in every source it fits. */
const blanks = (store: string, repo: string) => {
  const lines = fs.readFileSync(path.join(store, 'typescript-outlines.json'), 'utf8').split('\n').slice(1).filter((l) => l.indexOf('\t') === 65)
  const texts = SOURCES.map((p) => fs.readFileSync(path.join(repo, p), 'utf8'))
  return lines.flatMap((l) => (JSON.parse(l.slice(66)).r as Array<[number, number]>).flatMap(([a, b]) => texts.map((t) => t.slice(a - 1, b + 1)).filter((s) => s.startsWith('{') && s.endsWith('}'))))
}

describe('#687 bodies no other file can see are read as blanks in files the index does not read again', () => {
  it('FR11173: the store keeps, for each source, the bodies another file cannot see and no pass reads into', async () => {
    const repo = tree(), store = tmpDir('pm-blank-store-')
    await load(repo, store)
    const kept = blanks(store, repo)
    for (const body of ['{ function inner(x: number): number { return x + 1 } return inner(v.name.length) }', '{ this.items = seed.slice() }', '{ this.items.push(v); return this }', '{ this.items[0] = v }', '{ const m = n * 2; return m + 0 }', '{ return new Store([]).items.length }', '{ return makeRouter() }']) expect(kept).toContain(body)
    for (const whole of ['{ return v.a + 1 }', '{ const out = v; return out }', "{ return import('./shapes') }", '{ return String(import.meta) }', '{ this.value = 1 }', "{ super({ id: 'save' }) }", '{ const r = makeRouter(); return r }']) expect(kept).not.toContain(whole)
    expect(kept.some((b) => b.includes("router.get('/size'"))).toBe(false)
    expect(kept.some((b) => b.includes('Query:'))).toBe(false)
  }, 120_000)

  it('FR11174 FR11175: a later process that reads files blank answers initialize and analyze as one without a store, also when it must analyse a file it read blank', async () => {
    const repo = tree(), store = tmpDir('pm-blank-store-')
    const alone = await load(repo, undefined)
    expect(alone.length).toBeGreaterThan(1000)
    // The first writes the store; the second reads every unchanged source blank, then analyses all of them, so parses each whole again.
    expect(await load(repo, store)).toBe(alone)
    expect(blanks(store, repo).length).toBeGreaterThan(5)
    expect(await load(repo, store)).toBe(alone)
    // After an edit: the edited file is parsed whole and every other one read blank while the routes, the resolver map and the VS Code
    // action are read; analysing them all then parses them whole again.
    fs.appendFileSync(path.join(repo, 'lib.ts'), 'export function added(): number { return 1 }\n')
    expect(await load(repo, store, ['lib.ts'])).toBe(await load(repo, undefined, ['lib.ts']))
    fs.appendFileSync(path.join(repo, 'lib.ts'), 'export function added2(): number { return 2 }\n')
    expect(await load(repo, store)).toBe(await load(repo, undefined))
    fs.writeFileSync(path.join(repo, 'shapes.ts'), 'export interface A { name: string; a: number; c?: string }\nexport interface B { name: string; b: number }\n')
    expect(await load(repo, store)).toBe(await load(repo, undefined))
  }, 240_000)

  it('FR11174: a program that holds Prisma parses whole the files whose blank bodies hold a Prisma Client call', async () => {
    const repo = tree({
      'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
      'prisma/schema.prisma': 'model User {\n  id Int @id\n}\n',
      'db.ts': "import { PrismaClient } from '@prisma/client'\nexport const prisma = new PrismaClient()\n",
      'users.ts': "import { prisma } from './db'\nexport async function count(): Promise<number> { return prisma.user.count() }\nexport function plain(): number { return 1 }\n",
      'other.ts': 'export const other = 1\n',
    }), store = tmpDir('pm-blank-store-'), paths = ['db.ts', 'other.ts', 'users.ts']
    expect(await load(repo, store, paths)).toBe(await load(repo, undefined, paths))
    fs.appendFileSync(path.join(repo, 'other.ts'), 'export const more = 2\n')
    expect(await load(repo, store, paths)).toBe(await load(repo, undefined, paths))
  }, 120_000)
})
