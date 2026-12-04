import { beforeAll, describe, expect, it } from 'vitest'
import { RESOLUTION_VERSION } from '../src/indexer/constrained/index.js'
import { indexedRepo, rows, symbolId, tool, withSnapshot } from './helpers.js'

// #1013 Go method sets: FR10650 a struct whose methods include every method name of a repository interface implements it, inferred; FR10651 value and pointer
// receivers both count and an asserted pair is not doubled; FR10652 an interface that embeds or has no methods is not matched; FR10653 another package's unexported
// methods do not satisfy an interface; FR10654 a single method that more than 40 structs have is skipped; FR10655 the note on every Go implements answer says the method-set rows are inferred and what is skipped, and the rules' version; FR10656 the traceability.
const many = Array.from({ length: 41 }, (_, i) => `type T${i} struct{}\n\nfunc (t T${i}) String() string { return "" }\n`).join('\n')
const FILES: Record<string, string> = {
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'a/a.go': `package a

type Store interface {
	// Open reads.
	Open(p string,
		q int) error
	Save(p string) error
}

type Mixed struct{}

func (m *Mixed) Open(p string, q int) error { return nil }
func (m Mixed) Save(p string) error         { return nil }
func (m Mixed) Extra()                      {}

type Partial struct{}

func (p *Partial) Open(p string, q int) error { return nil }

type Asserted struct{}

func (a *Asserted) Open(p string, q int) error { return nil }
func (a *Asserted) Save(p string) error         { return nil }

var _ Store = &Asserted{}

type Wrapper interface {
	Store
	Close() error
}

type Empty interface{}

type closer interface{ close() }

type Local struct{}

func (l Local) close() {}

type Reader interface{ ReadAll() []byte }

type Stringer interface{ String() string }
`,
  'b/b.go': `package b

type Other struct{}

func (o Other) close()          {}
func (o Other) ReadAll() []byte { return nil }
`,
  'c/c.go': 'package c\n\n' + many,
}

describe('#1013 Go method sets', () => {
  let dataDir: string, edges: string[], kinds: Array<{ rule?: string; resolution: string }>
  beforeAll(async () => {
    ({ dataDir } = await indexedRepo(FILES))
    edges = withSnapshot(dataDir, (db) => rows(db, 'implements').map((r) => `${r.from} -> ${r.candidates.map((c) => c.split('@')[0]).join(',')}`).sort())
    kinds = withSnapshot(dataDir, (db) => rows(db, 'implements').map((r) => ({ rule: (r.detail as { rule?: string })?.rule, resolution: r.resolution })))
  }, 300000)

  it('FR10650 FR10651 a struct with every method name, value or pointer receiver, implements the interface as an inferred candidate, and an asserted pair is one row', () => {
    expect(edges.filter((e) => e.endsWith('a/a:Store'))).toEqual(['a/a:Asserted -> a/a:Store', 'a/a:Mixed -> a/a:Store'])
    expect(kinds.filter((v) => v.rule === 'go_method_set').length).toBeGreaterThan(0)
    expect(kinds.filter((v) => v.rule === 'go_method_set').every((v) => v.resolution === 'candidate')).toBe(true)
  }, 240000)

  it('FR10652 an interface that embeds another, has no method, or whose struct lacks one is not matched', () => {
    expect(edges.filter((e) => /Wrapper|Empty|Partial/.test(e))).toEqual([])
  }, 240000)

  it('FR10653 another package\'s unexported method does not satisfy an interface, an exported one does, and the same package\'s unexported one does', () => {
    expect(edges.filter((e) => e.includes('closer') || e.includes('Reader'))).toEqual(['a/a:Local -> a/a:closer', 'b/b:Other -> a/a:Reader'])
  }, 240000)

  it('FR10654 an interface whose only method more than 40 structs have is skipped', () => {
    expect(edges.filter((e) => e.endsWith('a/a:Stringer'))).toEqual([])
  }, 240000)

  it('FR10655 the Go implements note says the method-set rows are inferred and names the skips, and the rules\' version is 28 or later', () => {
    const answer = tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'a/a:Store'), types: ['implements'], direction: 'in', envelope: 'compact' }) as unknown as { limitations: string[] }
    const note = answer.limitations.join(' ')
    expect(note).toContain('inferred')
    expect(note).toContain('go_method_set')
    expect(note).toContain('embeds or constrains')
    expect(note).toContain('more than 40 structs')
    expect(RESOLUTION_VERSION).toBeGreaterThanOrEqual(28)
  }, 240000)
})
