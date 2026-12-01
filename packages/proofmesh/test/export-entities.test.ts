import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { openSnapshot } from '../src/meshstore/snapshot.js'
import { PRACTICE_DETECTOR_VERSION } from '../src/query/practices.js'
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

describe('FR3100 FR3101 FR3102 FR3103 FR3104 FR3105 FR3106 versioned entity export for an organisational knowledge graph', () => {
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
    const run = (name: string, ...flags: string[]) => cli(['--data-dir', dataDir, 'export', repoId, '--out', path.join(out, name), '--include-names', ...flags])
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
    expect(inc.filter((r) => r.kind !== 'summary').map((r) => `${r.record}:${r.key}`).sort()).toEqual([`entity:endpoint:${name}:POST users`, `removed:env_var:${name}:API_KEY`])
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
    expect(cli(['--data-dir', a.dataDir, 'export', a.repoId, '--format', 'entities', '--workspace', 'shop', '--include-names', '--out', f]).status).toBe(0)
    const link = lines(f).find((r) => r.kind === 'link')!
    expect(link).toMatchObject({ type: 'calls_endpoint', rule: 'http_route', from: 'function:client:src/client:load', to: expect.stringContaining(':GET users/{id}') })
    expect(cli(['--data-dir', a.dataDir, 'export', a.repoId, '--format', 'utopia', '--workspace', 'shop', '--include-names', '--out', u]).status).toBe(0)
    expect(lines(u).find((x) => x.external_id === link.key)!.s[0].slice(1, 4)).toEqual([link.from, 'calls', link.to])
    expect(cli(['--data-dir', a.dataDir, 'export', a.repoId, '--format', 'entities', '--workspace', 'nope', '--out', path.join(out, 'x')]).status).not.toBe(0)
  }, 240000)

  it('FR3104 exports per-repository summary facts with evidence; FR3105 a new commit closes the prior fact and links it; FR3106 the header says when the tree moved past the snapshot', async () => {
    const repo = tmpDir('pm-summary-git-')
    fs.mkdirSync(path.join(repo, 'src'))
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), tsconfig)
    fs.writeFileSync(path.join(repo, 'src/app.ts'), app())
    git(repo, 'init', '-q')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'one')
    const { dataDir, repoId, snapshotId } = await indexedDataDir(repo)
    const out = tmpDir('pm-summary-')
    const run = (name: string, ...flags: string[]) => cli(['--data-dir', dataDir, 'export', repoId, '--out', path.join(out, name), '--include-names', ...flags])
    expect(run('full.jsonl', '--format', 'entities').status).toBe(0)
    const [head, ...full] = lines(path.join(out, 'full.jsonl'))
    const name = head!.repository as string
    const practiceFacts = full.filter((r) => r.kind === 'summary' && r.fact.detector_version)
    const facts = Object.fromEntries(full.filter((r) => r.kind === 'summary' && !r.fact.detector_version).map((r) => [r.name, r]))
    // FR6004: a practice fact (its sites and the covered ones) carries the detector version, and the version is part of its id.
    expect(practiceFacts.map((r) => r.name).sort()).toEqual(['bulkhead', 'circuit_breaker', 'idempotency', 'retry', 'timeout'].flatMap((p) => [`${p}_covered`, `${p}_sites`]).sort())
    for (const r of practiceFacts) expect(r.fact).toMatchObject({ detector_version: PRACTICE_DETECTOR_VERSION, tool_version: head!.tool_version, value: 0 })
    expect(Object.keys(facts).sort()).toEqual(['channels_consumed', 'channels_published', 'endpoints_exposed', 'tables'])
    expect(facts.endpoints_exposed).toMatchObject({ key: `summary:${name}:endpoints_exposed`, commit: head!.commit, commit_time: head!.commit_time, valid_from: head!.commit_time, valid_to: null, supersedes: null, fact: { value: 1, tool_version: head!.tool_version } })
    expect(facts.endpoints_exposed.fact.fact_id).toMatch(/^[0-9a-f]{64}$/)
    expect(facts.endpoints_exposed.fact.definition_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(facts.endpoints_exposed.fact.evidence)).toEqual({ tool: 'find_symbols', arguments: { repository_id: repoId, snapshot_id: snapshotId, kinds: ['endpoint'] } })
    expect(head).toMatchObject({ head_commit: head!.commit, stale: false })

    // The same commit re-indexed: nothing to send. A new commit: each fact is closed at the new commit's time and the new one names it.
    await indexRepository(dataDir, repoId)
    expect(run('same.jsonl', '--format', 'entities', '--since', path.join(out, 'full.jsonl')).status).toBe(0)
    expect(lines(path.join(out, 'same.jsonl')).filter((r) => r.kind === 'summary' || r.record === 'closed')).toEqual([])
    fs.writeFileSync(path.join(repo, 'src/app.ts'), app("app.post('/users', (c) => c.json('ok'))\n"))
    git(repo, 'commit', '-qam', 'two')
    await indexRepository(dataDir, repoId)
    expect(run('inc.jsonl', '--format', 'entities', '--since', path.join(out, 'full.jsonl')).status).toBe(0)
    const [ihead, ...inc] = lines(path.join(out, 'inc.jsonl'))
    const closed = inc.find((r) => r.record === 'closed' && r.key.endsWith(':endpoints_exposed'))!
    const next = inc.find((r) => r.record === 'entity' && r.key.endsWith(':endpoints_exposed'))!
    expect(next).toMatchObject({ fact: { value: 2 }, supersedes: facts.endpoints_exposed.fact.fact_id, valid_from: ihead!.commit_time })
    expect(closed).toMatchObject({ fact_id: facts.endpoints_exposed.fact.fact_id, superseded_by: next.fact.fact_id, valid_to: ihead!.commit_time })
    expect(inc.filter((r) => r.record === 'closed')).toHaveLength(14) // the four counts and the ten practice facts
    expect(run('u.jsonl', '--format', 'utopia', '--since', path.join(out, 'full.jsonl')).status).toBe(0)
    const u = lines(path.join(out, 'u.jsonl')).find((b) => b.external_id === next.key)!
    expect(u.s[0].slice(1, 5)).toEqual([`repository:${name}`, 'endpoints exposed', null, '2'])
    expect(u.s[0][5]).toMatchObject({ commit: ihead!.commit, supersedes: facts.endpoints_exposed.fact.fact_id })

    // A commit after the snapshot is not folded in: the facts are exported as they were and the header says they are stale.
    fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const x = 1\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'three')
    expect(run('stale.jsonl', '--format', 'entities').status).toBe(0)
    expect(lines(path.join(out, 'stale.jsonl'))[0]).toMatchObject({ stale: true, commit: ihead!.commit })
  }, 240000)

  it('FR3500 FR3501 FR3502 FR3503 keeps an entity id across a re-index of one commit; a rename or move under --since links the new key to the old with renamed_from, and the old key is removed with renamed_to, pinned across two commits', async () => {
    const repo = tmpDir('pm-ids-git-')
    fs.mkdirSync(path.join(repo, 'src/billing'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), tsconfig)
    fs.writeFileSync(path.join(repo, 'src/app.ts'), app())
    fs.writeFileSync(path.join(repo, 'src/billing/invoice.ts'), 'export const invoice = (n: number) => n * 2\n')
    fs.writeFileSync(path.join(repo, 'src/billing/tax.ts'), 'export const tax = (n: number) => n / 5\n')
    git(repo, 'init', '-q')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'one')
    const { dataDir, repoId, snapshotId } = await indexedDataDir(repo)
    const out = tmpDir('pm-ids-')
    const run = (name: string, ...flags: string[]) => expect(cli(['--data-dir', dataDir, 'export', repoId, '--format', 'entities', '--include-names', '--out', path.join(out, name), ...flags]).status).toBe(0)
    const ids = (f: string) => lines(path.join(out, f)).filter((r) => r.record === 'entity' && r.kind !== 'summary').map((r) => `${r.key}=${r.digest}`).sort()
    run('one.jsonl')
    const name = lines(path.join(out, 'one.jsonl'))[0]!.repository as string
    expect(ids('one.jsonl').some((x) => x.startsWith(`area:${name}:src/billing=`))).toBe(true)

    // The same commit indexed again: the same ids and digests, and no rename.
    await indexRepository(dataDir, repoId)
    run('again.jsonl')
    expect(ids('again.jsonl')).toEqual(ids('one.jsonl'))
    expect(lines(path.join(out, 'again.jsonl')).some((r) => r.renamed_from)).toBe(false)

    // A second commit moves the directory unchanged: the endpoint keeps its id, the area has a new one that names the old.
    git(repo, 'mv', 'src/billing', 'src/payments')
    git(repo, 'commit', '-qm', 'two')
    expect((await indexRepository(dataDir, repoId)).snapshotId).not.toBe(snapshotId)
    run('two.jsonl', '--since', path.join(out, 'one.jsonl'))
    const inc = lines(path.join(out, 'two.jsonl')).slice(1).filter((r) => r.kind !== 'summary' && r.record !== 'closed')
    expect(inc.map((r) => `${r.record}:${r.key}`).sort()).toEqual([`entity:area:${name}:src/payments`, `removed:area:${name}:src/billing`])
    expect(inc.find((r) => r.record === 'entity')).toMatchObject({ renamed_from: `area:${name}:src/billing` })
    expect(inc.find((r) => r.record === 'removed')).toMatchObject({ renamed_to: `area:${name}:src/payments` })
    run('full2.jsonl')
    expect(ids('full2.jsonl').filter((x) => x.startsWith(`endpoint:${name}:GET users/{id}=`))).toEqual(ids('one.jsonl').filter((x) => x.startsWith(`endpoint:${name}:GET users/{id}=`)))
    // A full export has no earlier side to compare, so it names no rename.
    expect(lines(path.join(out, 'full2.jsonl')).some((r) => r.renamed_from)).toBe(false)
  }, 240000)
})

describe('FR3260 FR3261 FR3262 FR3263 FR3264 export redaction: which repositories and kinds leave the machine', () => {
  async function shop() {
    const a = await indexedRepo({ 'tsconfig.json': tsconfig, 'src/app.ts': app() })
    const bRepo = tmpDir('pm-redact-b-')
    fs.mkdirSync(path.join(bRepo, 'src'))
    fs.writeFileSync(path.join(bRepo, 'src/client.ts'), 'export function loadSecretLedger() { return fetch("/users/1") }\n')
    const c = Catalog.open(a.dataDir)
    const b = c.addRepository(bRepo, 'zeta-private-client')
    c.addToWorkspace('shop', [a.repoId, b.id], 'test')
    const name = c.repository(a.repoId).name
    c.close()
    const bSnap = (await indexRepository(a.dataDir, b.id)).snapshotId
    writeLinkFile(a.dataDir, 'shop', [{ repository_id: a.repoId, snapshot_id: a.snapshotId, name }, { repository_id: b.id, snapshot_id: bSnap, name: 'zeta-private-client' }],
      [{ type: 'calls_endpoint', rule: 'http_route', source: [b.id, symbolIn(a.dataDir, bSnap, "kind = 'function'")], target: [a.repoId, symbolIn(a.dataDir, a.snapshotId, "kind = 'endpoint'")], confidence: 1, resolution: 'resolved' }])
    const out = tmpDir('pm-redact-')
    const run = (file: string, format: string, ...flags: string[]) => cli(['--data-dir', a.dataDir, 'export', a.repoId, '--format', format, '--workspace', 'shop', '--out', path.join(out, file), ...flags])
    const bytes = (file: string) => fs.readFileSync(path.join(out, file), 'utf8')
    const read = (file: string) => lines(path.join(out, file))
    const allow = (yaml: string) => { fs.mkdirSync(path.join(a.repo, '.proofmesh'), { recursive: true }); fs.writeFileSync(path.join(a.repo, '.proofmesh/export.yaml'), yaml) }
    return { a, b, name, run, bytes, read, allow }
  }

  it('FR3261 the default is counts only: a denied repository\'s names and paths are absent from the bytes; FR3263 the export lists what it withheld', async () => {
    const { a, name, run, bytes, read } = await shop()
    for (const format of ['entities', 'utopia']) {
      const r = run(`d.${format}`, format)
      expect(r.status).toBe(0)
      expect(r.stdout).toMatch(/withheld/)
      const text = bytes(`d.${format}`)
      for (const s of [name, 'zeta-private-client', 'src/app.ts', 'src/client', 'loadSecretLedger', 'users/{id}', 'API_KEY']) expect(text, s).not.toContain(s)
      expect(text).toContain(a.repoId)
    }
    const [head, ...records] = read('d.entities')
    expect(head).toMatchObject({ repository: a.repoId, withheld: { kinds: { area: 2, endpoint: 1, env_var: 1, link: 1 } } })
    expect(head!.withheld.repositories).toContain(a.repoId)
    expect(records.map((r) => r.kind).sort()).toEqual(['repository', ...Array(14).fill('summary')])
    expect(records.find((r) => r.name === 'endpoints_exposed')).toMatchObject({ key: `summary:${a.repoId}:endpoints_exposed`, fact: { value: 1 } })
    const u = read('d.utopia').find((b) => b.external_id === `withheld:${a.repoId}`)!
    expect(JSON.parse(u.s[0][4])).toMatchObject({ kinds: { endpoint: 1, link: 1 } })
  }, 240000)

  it('FR3260 FR3262 the allowlist file lets chosen kinds of chosen repositories out; a link needs both of its repositories', async () => {
    const { b, name, run, bytes, read, allow } = await shop()
    allow(`schema_version: "0.1"\nrepositories: [${name}]\nkinds: [endpoint, link]\n`)
    expect(run('one.jsonl', 'entities').status).toBe(0)
    const one = read('one.jsonl')
    expect(one[0]).toMatchObject({ repository: name, withheld: { kinds: { area: 2, env_var: 1, link: 1 } } })
    expect(one.find((r) => r.kind === 'endpoint')).toMatchObject({ key: `endpoint:${name}:GET users/{id}`, path: 'src/app.ts' })
    expect(one.some((r) => r.kind === 'env_var' || r.kind === 'link')).toBe(false)
    for (const s of ['zeta-private-client', 'src/client', 'loadSecretLedger', 'API_KEY']) expect(bytes('one.jsonl'), s).not.toContain(s)
    expect(one[0]!.withheld.repositories).toEqual([b.id])

    allow(`schema_version: "0.1"\nrepositories: ["${name}", "zeta-private-client"]\nkinds: [link]\n`)
    expect(run('two.jsonl', 'entities').status).toBe(0)
    const two = read('two.jsonl')
    expect(two.find((r) => r.kind === 'link')).toMatchObject({ from: 'function:zeta-private-client:src/client:loadSecretLedger' })
    expect(two.some((r) => r.kind === 'endpoint')).toBe(false)
    expect(two[0]!.withheld.kinds).not.toHaveProperty('link')

    allow('schema_version: "0.1"\nkinds: [passwords]\n')
    expect(run('bad.jsonl', 'entities').status).not.toBe(0)
  }, 240000)

  it('FR3264 FR3265 --include-names exports names and paths without a file, and is refused beside one', async () => {
    const { name, run, bytes, allow } = await shop()
    expect(run('all.jsonl', 'entities', '--include-names').status).toBe(0)
    expect(bytes('all.jsonl')).toContain(`endpoint:${name}:GET users/{id}`)
    allow('schema_version: "0.1"\n')
    expect(run('both.jsonl', 'entities', '--include-names').status).not.toBe(0)
  }, 240000)
})
