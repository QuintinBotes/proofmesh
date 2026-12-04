import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

type Entry = { reason: string; path: string; name: string | null }
const entries = (dataDir: string) => tool(dataDir, 'find_entry_points', {}).data.entries as Entry[]
const listed = (dataDir: string, reason: string) => entries(dataDir).filter((e) => e.reason === reason).map((e) => e.path)

describe('FR9940 to FR9943 FR10872 find_entry_points does not list a used Java or Go file as not_imported (#950)', () => {
  it('FR9940 FR9941 FR9942 FR9943 a Java class a file of its package uses, and every file of a Go package a file imports, are not listed; a file nothing uses is, and the answer says how Java and Go files are told apart', async () => {
    const { dataDir } = await indexedRepo({
      'src/main/java/shop/Repo.java': 'package shop;\nclass Repo { int find() { return 1; } }\n',
      'src/main/java/shop/Service.java': 'package shop;\nclass Service { int run() { return new Repo().find(); } }\n',
      'src/main/java/shop/Orphan.java': 'package shop;\nclass Orphan { int idle() { return 3; } }\n',
      'go.mod': 'module example.com/shop\n\ngo 1.21\n',
      'store/store.go': 'package store\nfunc Find() int { return 1 }\n',
      'store/count.go': 'package store\nfunc Count() int { return 2 }\n',
      'main.go': 'package main\nimport "example.com/shop/store"\nfunc main() { store.Find() }\n',
    })
    expect(listed(dataDir, 'not_imported')).toEqual(['main.go', 'src/main/java/shop/Orphan.java', 'src/main/java/shop/Service.java'])
    expect(tool(dataDir, 'find_entry_points', {}).limitations.join('\n')).toContain('Java, Kotlin and Go files of one package use each other with no import')
  }, 180000)
})

describe('FR9944 FR9945 an endpoint that is only the target of an outbound call is not an entry point (#952)', () => {
  it('FR9944 FR9945 the handler of app/api/orders/route.ts is listed once; the fetch in page.tsx is not, and the answer says clients are left out', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': JSON.stringify({ name: 'web', dependencies: { next: '14.0.0' } }),
      'app/api/orders/route.ts': 'export async function GET() { return Response.json([]) }\n',
      'app/orders/page.tsx': 'export default async function Page() { await fetch("/api/orders"); return null }\n',
    })
    expect(entries(dataDir).filter((e) => e.reason === 'endpoint').map((e) => [e.name, e.path])).toEqual([['GET api/orders', 'app/api/orders/route.ts']])
    expect(tool(dataDir, 'find_entry_points', {}).limitations.join('\n')).toContain('only the target of an outbound call')
    // The client symbol is still there, for the link rule to match.
    withSnapshot(dataDir, (db) => {
      expect((db.prepare("select count(*) as n from symbol where kind = 'endpoint' and qualified_name = 'GET api/orders'").get() as { n: number }).n).toBe(2)
    })
  }, 180000)
})

describe('FR9946 to FR9949 Express in CommonJS yields endpoints (#953)', () => {
  it('FR9946 FR9947 require("express") binds an app and a router, as an import does, through a default, a destructured or a direct require', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': JSON.stringify({ name: 'cart', dependencies: { express: '^4.18.0' } }),
      'server.js': [
        "const express = require('express');",
        "const { Router } = require('express');",
        "const app = express();",
        "const items = Router();",
        "const admin = require('express').Router();",
        "app.get('/cart/:id', (req, res) => res.json({}));",
        "items.post('/add', (req, res) => res.json({}));",
        "admin.delete('/clear', (req, res) => res.json({}));",
        "app.use('/items', items);",
        "app.use('/admin', admin);",
        "app.listen(8080);",
        '',
      ].join('\n'),
    })
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select e.qualified_name as endpoint, h.name as handler, json_extract(a.detail, '$.rule') as rule from assertion a join symbol e on e.id = a.source_id join symbol h on h.id = a.target_id where a.type = 'exposes' and a.resolution = 'resolved' order by e.qualified_name").all() as Array<{ endpoint: string; handler: string; rule: string }>
      expect(rows.map((r) => [r.endpoint, r.rule])).toEqual([['DELETE admin/clear', 'express_route'], ['GET cart/{id}', 'express_route'], ['POST items/add', 'express_route']])
      expect(rows.find((r) => r.endpoint === 'GET cart/{id}')!.handler).toBe("app.get('/cart/:id')")
    })
    expect(entries(dataDir).filter((e) => e.reason === 'endpoint').map((e) => e.name).sort()).toEqual(['DELETE admin/clear', 'GET cart/{id}', 'POST items/add'])
  }, 180000)

  it('FR9948 a require of another module, or one that is not a literal, binds nothing', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': JSON.stringify({ name: 'cart', dependencies: { express: '^4.18.0' } }),
      'server.js': "const name = 'express';\nconst a = require(name);\nconst b = require('./local');\na.get('/x', (req, res) => res.json({}));\nb.get('/y', (req, res) => res.json({}));\n",
    })
    expect(entries(dataDir).filter((e) => e.reason === 'endpoint')).toEqual([])
  }, 180000)

  it('FR9949 the TypeScript adapter is at least 0.2.34', () => {
    const version = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'typescript', 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(version[0]! * 1e6 + version[1]! * 1e3 + version[2]!).toBeGreaterThanOrEqual(2034)
  })
})
