import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { openSnapshot } from '../src/meshstore/snapshot.js'
import { cli, indexedDataDir, indexedRepo, tmpDir } from './helpers.js'
import { writeLinkFile } from './helpers-links.js'

const tsconfig = JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true }, include: ['src'] })
const app = (extra = '', env = 'process.env.API_KEY') => "import { Hono } from 'hono'\nconst app = new Hono()\napp.get('/users/:id', (c) => c.json(" + env + '))\n' + extra + 'export default app\n'
const lines = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
const git = (repo: string, ...args: string[]) => expect(spawnSync('git', ['-C', repo, '-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args]).status).toBe(0)

function symbolIn(dataDir: string, snapshotId: string, where: string): string {
  const c = Catalog.open(dataDir)
  const db = openSnapshot(c, c.snapshot(snapshotId)!)
  try { return db.prepare(`select id from symbol where ${where} order by id limit 1`).pluck().get() as string } finally { db.close(); c.close() }
}

describe('FR3100 FR3101 FR3102 FR3103 versioned entity export for an organisational knowledge graph', () => {
  it('FR3100 exports keyed entities, each with commit and time; FR3101 sends only changes since an earlier export; FR3102 maps to the utopia contract', async () => {
    const repo = tmpDir('pm-entities-git-')
    fs.mkdirSync(path.join(repo, 'src'))
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), tsconfig)
    fs.writeFileSync(path.join(repo, 'src/app.ts'), app())
    git(repo, 'init', '-q')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'one')
    const { dataDir, repoId, snapshotId } = await indexedDataDir(repo)
    const first = { snapshotId }
    const out = tmpDir('pm-entities-')
    const run = (name: string, ...flags: string[]) => cli(['--data-dir', dataDir, 'export', repoId, '--out', path.join(out, name), ...flags])
    expect(run('full.jsonl', '--format', 'entities').status).toBe(0)
    const [head, ...full] = lines(path.join(out, 'full.jsonl'))
    expect(head).toMatchObject({ record: 'header', format: 'proofmesh.entities', snapshot: first.snapshotId, full: true })
    expect(head!.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(head!.commit_time).toMatch(/^\d{4}-\d\d-\d\dT/)
    const name = head!.repository as string
    const byKey = Object.fromEntries(full.map((r) => [r.key, r]))
    expect(byKey[`repository:${name}`]).toMatchObject({ kind: 'repository', commit: head!.commit, commit_time: head!.commit_time })
    expect(byKey[`endpoint:${name}:GET users/{id}`]).toMatchObject({ kind: 'endpoint', path: 'src/app.ts', snapshot: first.snapshotId })
    expect(byKey[`env_var:${name}:API_KEY`]).toMatchObject({ kind: 'env_var' })
    expect(byKey[`area:${name}:src`]).toMatchObject({ kind: 'area' })

    // A new route and a removed env read: the increment carries the added entity and a removal, not the unchanged ones.
    fs.writeFileSync(path.join(repo, 'src/app.ts'), app("app.post('/users', (c) => c.json('ok'))\n", "'k'"))
    await indexRepository(dataDir, repoId)
    expect(run('inc.jsonl', '--format', 'entities', '--since', path.join(out, 'full.jsonl')).status).toBe(0)
    const [ihead, ...inc] = lines(path.join(out, 'inc.jsonl'))
    expect(ihead).toMatchObject({ full: false, since: { snapshot: first.snapshotId } })
    expect(inc.map((r) => `${r.record}:${r.key}`).sort()).toEqual([`entity:endpoint:${name}:POST users`, `removed:env_var:${name}:API_KEY`])
    // a snapshot id works too, and an existing export is never replaced
    expect(run('inc2.jsonl', '--format', 'entities', '--since', first.snapshotId).status).toBe(0)
    expect(run('inc2.jsonl', '--format', 'entities').status).not.toBe(0)

    expect(run('u.jsonl', '--format', 'utopia', '--since', first.snapshotId).status).toBe(0)
    const u = lines(path.join(out, 'u.jsonl'))
    const post = u.find((b) => b.external_id === `endpoint:${name}:POST users`)!
    expect(Object.keys(post).sort()).toEqual(['doc_time', 'e', 'external_id', 'n', 's'])
    expect(post.s[0].slice(0, 5)).toEqual([null, `endpoint:${name}:POST users`, 'belongs to', `repository:${name}`, null])
    expect(u.find((b) => b.external_id === `env_var:${name}:API_KEY`)).toMatchObject({ deleted: true })
  }, 240000)

  it('FR3100 includes cross-repository contract links from the workspace link file', async () => {
    const a = await indexedRepo({ 'tsconfig.json': tsconfig, 'src/app.ts': app() })
    const bRepo = tmpDir('pm-entities-b-')
    fs.mkdirSync(path.join(bRepo, 'src'))
    fs.writeFileSync(path.join(bRepo, 'src/client.ts'), 'export function load() { return fetch("/users/1") }\n')
    const c = Catalog.open(a.dataDir)
    const b = c.addRepository(bRepo, 'client')
    c.addToWorkspace('shop', [a.repoId, b.id], 'test')
    c.close()
    const bSnap = (await indexRepository(a.dataDir, b.id)).snapshotId
    writeLinkFile(a.dataDir, 'shop', [{ repository_id: a.repoId, snapshot_id: a.snapshotId, name: 'a' }, { repository_id: b.id, snapshot_id: bSnap, name: 'client' }],
      [{ type: 'calls_endpoint', rule: 'http_route', source: [b.id, symbolIn(a.dataDir, bSnap, "kind = 'function'")], target: [a.repoId, symbolIn(a.dataDir, a.snapshotId, "kind = 'endpoint'")], confidence: 1, resolution: 'resolved' }])
    const out = tmpDir('pm-entities-')
    const f = path.join(out, 'l.jsonl'), u = path.join(out, 'u.jsonl')
    expect(cli(['--data-dir', a.dataDir, 'export', a.repoId, '--format', 'entities', '--workspace', 'shop', '--out', f]).status).toBe(0)
    const link = lines(f).find((r) => r.kind === 'link')!
    expect(link).toMatchObject({ type: 'calls_endpoint', rule: 'http_route', from: 'function:client:src/client:load', to: expect.stringContaining(':GET users/{id}') })
    expect(cli(['--data-dir', a.dataDir, 'export', a.repoId, '--format', 'utopia', '--workspace', 'shop', '--out', u]).status).toBe(0)
    expect(lines(u).find((x) => x.external_id === link.key)!.s[0].slice(1, 4)).toEqual([link.from, 'calls', link.to])
    expect(cli(['--data-dir', a.dataDir, 'export', a.repoId, '--format', 'entities', '--workspace', 'nope', '--out', path.join(out, 'x')]).status).not.toBe(0)
  }, 240000)
})
