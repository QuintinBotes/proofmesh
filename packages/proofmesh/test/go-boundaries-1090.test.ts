import { beforeAll, describe, expect, it } from 'vitest'
import type { CheckBoundariesData } from '../src/core/generated.js'
import { cli, indexedRepo, json, rows, withSnapshot } from './helpers.js'

// #1090 #1091 #1097 #1101 Go boundaries: FR10900 an interface that embeds another of its package or of an imported one is matched on the whole method set; FR10901 a Go import
// of a package of this module is an observed row; FR10902 check does not count an inferred implements row as a violation; FR10903 check prints one row per Go package import naming
// the package directory; FR10904 --observed-only reports the Go import; FR10905 the traceability.
const FILES: Record<string, string> = {
  'go.mod': 'module ex.com/m\n\ngo 1.22\n',
  '.proofmesh/boundaries.yaml': json({ schema_version: '0.1', areas: { api: ['pkg/api/**'], services: ['pkg/services/**'] }, rules: [{ name: 'services-no-api', from: 'services', deny: ['api'] }] }),
  'pkg/api/log.go': 'package api\n\ntype DebugOnlyLogger interface { Debug(msg string, args ...interface{}) }\n\nfunc Parse(b []byte) {}\n',
  'pkg/api/more.go': 'package api\n\nfunc More() {}\n',
  'pkg/services/xorm.go': 'package services\n\ntype XormLogger struct{}\n\nfunc (s *XormLogger) Debug(v ...any) {}\n',
  'pkg/services/real.go': 'package services\n\nimport "ex.com/m/pkg/api"\n\nfunc Use() { api.Parse(nil) }\n',
  'fw/plugin.go': 'package fw\n\ntype Plugin interface{ Name() string }\n',
  'fw/score.go': 'package fw\n\nimport "ex.com/m/fw/sub"\n\ntype Score interface {\n\tPlugin\n\tsub.Ext\n\tScore(n int) int\n}\n',
  'fw/sub/sub.go': 'package sub\n\ntype Ext interface{ Extensions() int }\n',
  'impl/impl.go': 'package impl\n\ntype P struct{}\n\nfunc (P) Name() string { return "" }\nfunc (P) Extensions() int { return 0 }\nfunc (P) Score(n int) int { return n }\n\ntype Half struct{}\n\nfunc (Half) Name() string { return "" }\nfunc (Half) Score(n int) int { return n }\n',
}

describe('#1090 #1091 #1097 #1101 Go boundaries', () => {
  let dataDir: string, repoId: string
  beforeAll(async () => { ({ dataDir, repoId } = await indexedRepo(FILES)) }, 300000)

  it('FR10900 an interface embedding another of its package or an imported package is matched on every method name', () => {
    const edges = withSnapshot(dataDir, (db) => rows(db, 'implements').map((r) => `${r.from} -> ${r.candidates.map((c) => c.split('@')[0]).join(',')}`))
    expect(edges.filter((e) => e.endsWith('fw/score:Score'))).toEqual(['impl/impl:P -> fw/score:Score'])
  }, 240000)

  const check = (...flags: string[]) => {
    const res = cli(['--data-dir', dataDir, 'check', repoId, '--json', ...flags])
    return { status: res.status, data: JSON.parse(res.stdout) as CheckBoundariesData }
  }

  it('FR10901 FR10902 FR10903 the import is one observed row to the package directory and the name-matched implements row is no violation', () => {
    const { status, data } = check()
    expect(status).toBe(1)
    expect(data.violations.filter((v) => v.type === 'implements')).toEqual([])
    expect(data.violations.filter((v) => v.type === 'imports').map((v) => [v.path, v.line, v.to.name, v.basis])).toEqual([['pkg/services/real.go', 3, 'pkg/api', 'observed']])
  })

  it('FR10904 --observed-only reports the Go import', () => {
    const { status, data } = check('--observed-only')
    expect(status).toBe(1)
    expect(data.violations.map((v) => [v.type, v.to.name])).toEqual([['imports', 'pkg/api']])
  })
})
