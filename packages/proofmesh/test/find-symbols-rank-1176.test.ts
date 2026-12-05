import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

const files = {
  'app/run.go': 'package app\n\ntype Server struct{}\n\nfunc (s *Server) Run() error { return nil }\n\nfunc helper() {\n\ttype Run struct{ a int }\n\t_ = Run{}\n}\n',
  'app/run.sh': '#!/bin/sh\nrun() { echo hi; }\n',
}

describe('FR11480, FR11481: find_symbols ranks a declaration above a function-local one and a module (#1176)', () => {
  it('FR11480 Server.Run ranks first among exact matches, the local struct last, and the order is stable', async () => {
    const { dataDir } = await indexedRepo(files)
    const run = () => (tool(dataDir, 'find_symbols', { text: 'Run' }).data as any).symbols as Array<{ name: string; qualified_name: string; kind: string }>
    const a = run()
    const exact = a.filter((s) => s.name.toLowerCase() === 'run')
    expect(exact[0]?.qualified_name).toMatch(/:Server\.Run$/)
    expect(exact.at(-1)?.qualified_name).toMatch(/:helper\.Run$/)
    expect(exact.findIndex((s) => s.kind === 'module')).toBeGreaterThan(0)
    expect(run()).toEqual(a)
  }, 180000)
})
