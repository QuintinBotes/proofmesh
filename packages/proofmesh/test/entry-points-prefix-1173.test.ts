import { describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { findEntryPoints } from '../src/query/structure.js'
import { isTestPath } from '../src/query/tests.js'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

type Entry = { reason: string; path: string; line: number; name: string | null; manifest?: string; target?: string }
const FILES = {
  'go.mod': 'module example.com/shop\n\ngo 1.21\n',
  'cmd/api/main.go': 'package main\nimport "example.com/shop/pkg/store"\nfunc main() { store.Find() }\n',
  'cmd/worker/main.go': 'package main\nfunc main() {}\n',
  'pkg/store/store.go': 'package store\nfunc Find() int { return 1 }\n',
  'pkg/store/count.go': 'package store\nfunc Count() int { return 2 }\n',
  'pkg/api/api.go': 'package api\nimport "net/http"\nfunc Register(m *http.ServeMux) { m.HandleFunc("/dash", Dash) }\n',
  'pkg/api/dashboard.go': 'package api\nimport "net/http"\nfunc Dash(w http.ResponseWriter, r *http.Request) {}\n',
  'web/package.json': JSON.stringify({ name: 'web', main: 'src/index.ts', bin: { web: 'src/cli.ts' } }),
  'web/src/index.ts': 'export const a = 1\n',
  'web/src/cli.ts': "import { a } from './index'\nconsole.log(a)\n",
  'web/src/orphan.ts': 'export const o = 1\n',
  Dockerfile: 'FROM node:20\nCMD ["node", "web/src/orphan.ts"]\n',
}
const PREFIXES = ['', 'cmd', 'cmd/api/main.go', 'cmd/worker/main.go', 'pkg', 'pkg/api/dashboard.go', 'pkg/api/api.go', 'pkg/store', 'web', 'web/src/cli.ts', 'Dockerfile', 'nothing/here']
const line = (e: Entry) => [e.reason, `${e.path}:${e.line}`, e.name, e.manifest, e.target].filter((x) => x != null && x !== '').join(' ')

describe('FR11460 FR11461 FR11462 find_entry_points reads only the files under path_prefix (#1173)', () => {
  it('FR11460 FR11461 a prefixed answer lists the rows it listed before the prefix was pushed into the queries, and pages the same', async () => {
    const { dataDir } = await indexedRepo(FILES)
    const answers = Object.fromEntries(PREFIXES.map((p) => [p, (tool(dataDir, 'find_entry_points', p ? { path_prefix: p } : {}).data.entries as Entry[]).map(line)]))
    expect(answers).toEqual(EXPECTED)
    const first = tool(dataDir, 'find_entry_points', { limits: { max_rows: 2 } })
    const rest = tool(dataDir, 'find_entry_points', { cursor: first.completion.next_cursor })
    expect([...(first.data.entries as Entry[]), ...(rest.data.entries as Entry[])].map(line)).toEqual(answers[''])
  }, 180000)

  it('FR11460 the import and use rows read for a one-file prefix are a part of those read for the whole repository', async () => {
    const { dataDir } = await indexedRepo(FILES)
    const read = (prefix: string) => withSnapshot(dataDir, (db) => {
      let n = 0
      const prepare = db.prepare.bind(db)
      db.prepare = ((sql: string) => {
        const st = prepare(sql), all = st.all.bind(st)
        if (/join file fa /.test(sql)) st.all = ((...a: unknown[]) => { const r = all(...a) as unknown[]; n += r.length; return r }) as typeof st.all
        return st
      }) as typeof db.prepare
      findEntryPoints(db, new EvidenceStore(dataDir), { pathPrefix: prefix || undefined, includeTests: false, includeGenerated: false, isTest: isTestPath })
      return n
    })
    const whole = read(''), one = read('cmd/worker/main.go')
    expect(whole).toBeGreaterThan(0)
    expect(one).toBeLessThan(whole)
  }, 180000)
})

// Recorded from the answers before the prefix reached the queries (the routes are registered in api.go, so the endpoint row sits there, not at the handler).
const EXPECTED: Record<string, string[]> = {
  '': ['not_imported cmd/api/main.go:1', 'not_imported cmd/worker/main.go:1', 'not_imported pkg/api/api.go:1', 'not_imported pkg/api/dashboard.go:1', 'not_imported web/src/cli.ts:1', 'not_imported web/src/orphan.ts:1', 'endpoint pkg/api/api.go:3 ANY dash', 'main web/src/index.ts:1 web/package.json src/index.ts', 'bin web/src/cli.ts:1 web/package.json src/cli.ts'],
  Dockerfile: [],
  cmd: ['not_imported cmd/api/main.go:1', 'not_imported cmd/worker/main.go:1'],
  'cmd/api/main.go': ['not_imported cmd/api/main.go:1'],
  'cmd/worker/main.go': ['not_imported cmd/worker/main.go:1'],
  'nothing/here': [],
  pkg: ['not_imported pkg/api/api.go:1', 'not_imported pkg/api/dashboard.go:1', 'not_imported pkg/store/count.go:1', 'not_imported pkg/store/store.go:1', 'endpoint pkg/api/api.go:3 ANY dash'],
  'pkg/api/api.go': ['not_imported pkg/api/api.go:1', 'endpoint pkg/api/api.go:3 ANY dash'],
  'pkg/api/dashboard.go': ['not_imported pkg/api/dashboard.go:1'],
  'pkg/store': ['not_imported pkg/store/count.go:1', 'not_imported pkg/store/store.go:1'],
  web: ['not_imported web/src/cli.ts:1', 'not_imported web/src/orphan.ts:1', 'main web/src/index.ts:1 web/package.json src/index.ts', 'bin web/src/cli.ts:1 web/package.json src/cli.ts'],
  'web/src/cli.ts': ['not_imported web/src/cli.ts:1', 'bin web/src/cli.ts:1 web/package.json src/cli.ts'],
}
