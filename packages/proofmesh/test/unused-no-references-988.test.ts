// #988: where the language records no reference to a symbol, find_unused says possibly_used while another file or line names it, and unused only when nothing does.
import { describe, expect, it } from 'vitest'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

const FILES = {
  'go.mod': 'module example.com/app\n\ngo 1.21\n',
  'main.go': 'package main\n\nvar amqpUri = "amqp://x"\nvar neverNamed = 1\nvar rabbitChan = 2\n\nfunc main() {\n\tprintln(amqpUri)\n}\n',
  'other.go': 'package main\n\nfunc other() int {\n\treturn rabbitChan\n}\n',
}

describe('FR10270 to FR10272 find_unused and verify_claim need a mention-free name where the language records no reference (#988)', () => {
  it('FR10270 a Go variable read in a function is possibly_used, not unused; FR10271 one nothing names stays unused; FR10272 verify_claim does not support it', async () => {
    const { dataDir } = await indexedRepo(FILES)
    const found = tool(dataDir, 'find_unused', { kinds: ['variable'] })
    const rows = found.data.symbols as Array<{ name: string; group: string; sites?: number }>
    const group = (n: string) => rows.find((r) => r.name === n)?.group
    expect(group('amqpUri')).toBe('possibly_used')
    expect(group('rabbitChan')).toBe('possibly_used')
    expect(group('neverNamed')).toBe('unused')
    expect(rows.find((r) => r.name === 'amqpUri')!.sites).toBeGreaterThan(0)
    expect(found.limitations.join(' ')).toMatch(/records no reference to its kind .* unused only when nothing else names it/)
    const claim = (name: string) => (tool(dataDir, 'verify_claim', { claim: { statement: `${name} is unused.`, proposition: { type: 'unused', target: { name, path: 'main.go' } } } }) as any).data.verdict
    expect(claim('amqpUri')).not.toBe('supported')
    expect(claim('neverNamed')).toBe('supported')
  }, 240000)

  it('FR10273 `const c = require("x").Member` is used by c.connect(); FR10274 PHP `X::class` uses the class; FR10275 Flask errorhandler and before_request functions are framework registrations', async () => {
    const { dataDir } = await indexedRepo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { allowJs: true, checkJs: false, module: 'commonjs', target: 'ES2020' }, include: ['js/*.js'] }),
      'js/server.js': "const mongoClient = require('mongodb').MongoClient\nconst idle = require('mongodb').MongoClient\nfunction go() { return mongoClient.connect('x') }\nmodule.exports = { go }\n",
      'php/Database.php': '<?php\nnamespace App;\nclass Database {}\nclass Dormant {}\n',
      'php/Kernel.php': '<?php\nnamespace App;\nclass Kernel { function boot() { return Database::class; } }\n',
      'py/pay.py': 'from flask import Flask\napp = Flask(__name__)\n\n@app.errorhandler(Exception)\ndef exception_handler(e):\n    return str(e)\n\n@app.before_request\ndef guard():\n    return None\n\ndef idle_fn():\n    return 1\n',
    })
    const rows = (kinds: string[]) => tool(dataDir, 'find_unused', { kinds, include_tests: true }).data.symbols as Array<{ name: string; group: string; by?: string }>
    expect(rows(['variable']).filter((r) => r.group === 'unused').map((r) => r.name)).toEqual(['idle'])
    expect(rows(['class']).find((r) => r.name === 'Database')?.group).toBe('possibly_used')
    expect(rows(['class']).find((r) => r.name === 'Dormant')?.group).toBe('unused')
    const fns = rows(['function'])
    expect(fns.find((r) => r.name === 'exception_handler')?.by).toBe('framework')
    expect(fns.find((r) => r.name === 'guard')?.by).toBe('framework')
    expect(fns.find((r) => r.name === 'idle_fn')?.group).toBe('unused')
  }, 240000)

  it('FR10276 the syntax adapter is at least 0.8.7 and the TypeScript adapter at least 0.2.37', async () => {
    const { dataDir } = await indexedRepo({ 'tsconfig.json': '{"include":["*.ts"]}', 'a.ts': 'export const a = 1\n', 'm.go': 'package main\n' })
    const adapters = withSnapshot(dataDir, (db) => JSON.parse((db.prepare("select value from meta where key = 'adapters'").get() as { value: string }).value) as Array<{ id: string; version: string }>)
    const n = (id: string) => adapters.find((a) => a.id === id)!.version.split('.').map(Number).reduce((x, v) => x * 1000 + v, 0)
    expect(n('syntax')).toBeGreaterThanOrEqual(8007)
    expect(n('typescript')).toBeGreaterThanOrEqual(2037)
  }, 240000)
})
