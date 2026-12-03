import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

type Entry = { reason: string; path: string; name: string | null }
const endpoints = (dataDir: string) => (tool(dataDir, 'find_entry_points', {}).data.entries as Entry[]).filter((e) => e.reason === 'endpoint').map((e) => e.name).sort()
const exposes = (dataDir: string) => withSnapshot(dataDir, (db) => db.prepare("select e.qualified_name as endpoint, a.resolution as resolution, json_extract(a.detail, '$.why') as why, a.site_path as path from assertion a join symbol e on e.id = a.source_id where a.type = 'exposes' and e.kind in ('endpoint', 'function') order by a.site_path, a.id").all() as Array<{ endpoint: string; resolution: string; why: string | null; path: string }>)
const PKG = JSON.stringify({ name: 'cart', dependencies: { express: '^4.18.0' } })

describe('FR10010 to FR10018 an Express app handed over with module.exports is followed (#962)', () => {
  it('FR10010 FR10011 a route on `require("./app")`, and routes of a router required and mounted, resolve to endpoints', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': PKG,
      'app.js': "const express = require('express'); module.exports = express()\n",
      'routes.js': "const app = require('./app'); app.get('/health', (req, res) => res.send('ok'))\n",
      'items.js': "const { Router } = require('express');\nconst router = Router();\nrouter.post('/add', (req, res) => res.json({}));\nmodule.exports = router;\n",
      'main.js': "const app = require('./app');\nconst items = require('./items');\napp.use('/items', items);\n",
    })
    expect(endpoints(dataDir)).toEqual(['GET health', 'POST items/add'])
    expect(exposes(dataDir).filter((r) => r.resolution !== 'resolved')).toEqual([])
  }, 180000)

  it('FR10013 FR10014 FR10015 a route on a value whose export is not read is an unresolved exposes naming the module, and a database client is not blamed', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': PKG,
      'app.js': "const express = require('express'); const make = () => express(); module.exports = make()\n",
      'routes.js': "const app = require('./app'); app.get('/health', (req, res) => res.send('ok'))\n",
      'db.js': "module.exports = { get(sql, cb) { cb(null) } }\n",
      'use.js': "const db = require('./db'); db.get('/x', (e) => e)\n",
    })
    expect(endpoints(dataDir)).toEqual([])
    const unresolved = exposes(dataDir).filter((r) => r.resolution === 'unresolved')
    expect(unresolved.map((r) => r.path)).toEqual(['routes.js'])
    expect(unresolved[0]!.why).toContain('comes from app.js')
    const answer = tool(dataDir, 'find_entry_points', {}).limitations.join('\n')
    expect(answer).toContain('routes.js:1 (`app` comes from app.js')
  }, 180000)

  it('FR10012 a cycle of requires binds nothing', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': PKG,
      'a.js': "const b = require('./b'); module.exports = b\n",
      'b.js': "const a = require('./a'); module.exports = a\n",
      'use.js': "const a = require('./a'); a.get('/x', (req, res) => res.send('x'))\n",
    })
    expect(endpoints(dataDir)).toEqual([])
  }, 180000)

  it('FR10016 FR10017 FR10018 the TypeScript adapter is at least 0.2.35', () => {
    const version = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'typescript', 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(version[0]! * 1e6 + version[1]! * 1e3 + version[2]!).toBeGreaterThanOrEqual(2035)
  })
})
