import { createRequire } from 'node:module'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, withSnapshot, symbolId } from './helpers.js'

// #1013 Go implements: FR10460 a `var _ I = &T{}` assertion is an implements row from T to I, FR10461 every Go implements answer says implicit implementation is not resolved,
// FR10462 the syntax adapter version, FR10463 the traceability of each.
const FILES = {
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'storage/storage.go': `package storage

type ObjectStorage interface {
	Open(path string) (string, error)
	Save(path string, data string) error
}

type Wide interface {
	Save(a string) error
}
`,
  'storage/local.go': `package storage

type LocalStorage struct{}

var _ ObjectStorage = &LocalStorage{}

func (l *LocalStorage) Open(path string) (string, error) { return "", nil }
func (l LocalStorage) Save(path string, data string) error { return nil }
`,
  'storage/other.go': `package storage

type Other struct{}

func (o *Other) Open(path string) (string, error) { return "", nil }
func (o *Other) Save(path string, data string) error { return nil }

type Odd struct{}

func (o *Odd) Open(path string) (string, error) { return "", nil }
func (o *Odd) Save(a string) error { return nil }

var _ Wide = (*Odd)(nil)
`,
}

describe('#1013 Go implements', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)
  const relsOf = (name: string, direction: 'in' | 'out') => tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, name), types: ['implements'], direction, envelope: 'compact' }) as unknown as { data: { relationships: Array<{ other: { qualified_name?: string } }> }; limitations: string[] }
  const names = (name: string, direction: 'in' | 'out') => relsOf(name, direction).data.relationships.map((r) => r.other.qualified_name).sort()

  it('FR10460 an asserted pair is an implements row, with a value or a pointer receiver and either assertion form', () => {
    const edges = withSnapshot(dataDir, (db) => rows(db, 'implements').map((r) => `${r.from} -> ${r.candidates.map((c) => c.split('@')[0]).join(',')}`).sort())
    // The other types have the interfaces' method names too, so each pair is also an inferred method-set row (FR10650); the asserted pairs are not doubled.
    expect(edges).toEqual(['storage/local:LocalStorage -> storage/storage:ObjectStorage', 'storage/local:LocalStorage -> storage/storage:Wide', 'storage/other:Odd -> storage/storage:ObjectStorage', 'storage/other:Odd -> storage/storage:Wide', 'storage/other:Other -> storage/storage:ObjectStorage', 'storage/other:Other -> storage/storage:Wide'])
    expect(names('storage/storage:ObjectStorage', 'in')).toEqual(['storage/local:LocalStorage', 'storage/other:Odd', 'storage/other:Other'])
    expect(names('storage/storage:Wide', 'in')).toEqual(['storage/local:LocalStorage', 'storage/other:Odd', 'storage/other:Other'])
  }, 240000)

  it('FR10461 every Go implements answer carries the note, empty or not', () => {
    for (const [n, d] of [['storage/storage:ObjectStorage', 'in'], ['storage/other:Other', 'out'], ['storage/local:LocalStorage', 'out']] as const) expect(relsOf(n, d).limitations.join(' ')).toContain('not resolved')
  }, 240000)

  it('FR10462 the syntax adapter is at least 0.8.8', () => {
    const main = createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax')
    const out = spawnSync(process.execPath, [main], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspace: path.dirname(main), files: [] } }) + '\n', encoding: 'utf8', timeout: 20000 })
    const [a, b, c] = (JSON.parse(out.stdout.split('\n')[0]!) as { result: { adapter: { version: string } } }).result.adapter.version.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c! >= 8008).toBe(true)
  })
})
