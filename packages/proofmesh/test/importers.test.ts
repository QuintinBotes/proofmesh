import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

type Row = { type: string; resolution: string; other: { path: string } }
const importers = (d: string, path: string) => [...new Set((tool(d, 'get_relationships', { path, direction: 'in', types: ['imports'], include_tests: true }).data.relationships as Row[]).map((r) => r.other.path))].sort()
const dependents = (d: string, path: string) => (tool(d, 'analyze_impact', { paths: [path], types: ['imports'], include_inferred: true, limits: { max_depth: 12 } }).data.dependents as Array<{ path: string }>).map((r) => r.path).sort()

describe('FR3060 issue 597: the importers and dependents of a file are found through the candidate rows the syntax tier binds an import as', () => {
  it('FR3060 a Go package import names every file of its package, so the last of seven files has the importer, and so does a file two imports away', async () => {
    const files: Record<string, string> = { 'go.mod': 'module example.com/m\n\ngo 1.21\n' }
    for (const n of 'abcdefg') files[`lib/${n}.go`] = `package lib\n\nfunc F${n}() {}\n`
    files['app/main.go'] = 'package app\n\nimport "example.com/m/lib"\n\nfunc Run() { lib.Fa() }\n'
    files['cmd/main.go'] = 'package main\n\nimport "example.com/m/app"\n\nfunc main() { app.Run() }\n'
    const { dataDir } = await indexedRepo(files)
    for (const n of 'abcdefg') expect(importers(dataDir, `lib/${n}.go`), `lib/${n}.go`).toEqual(['app/main.go'])
    expect(importers(dataDir, 'app/main.go')).toEqual(['cmd/main.go'])
    expect(dependents(dataDir, 'lib/g.go')).toEqual(['app/main.go', 'cmd/main.go'])
  }, 240000)

  it('FR3060 a Java static import binds a member, so the file that declares the member has the importer; a C include binds the header and its includer is a dependent of what the header includes', async () => {
    const { dataDir } = await indexedRepo({
      'java/a/Util.java': 'package a;\n\npublic class Util {\n  public static int f() { return 1; }\n}\n',
      'java/b/Use.java': 'package b;\n\nimport static a.Util.f;\n\npublic class Use {\n  int g() { return f(); }\n}\n',
      'c/x.h': 'int x(void);\n',
      'c/y.h': '#include "x.h"\nint y(void);\n',
      'c/z.c': '#include "y.h"\nint z(void) { return y(); }\n',
    })
    expect(importers(dataDir, 'java/a/Util.java')).toEqual(['java/b/Use.java'])
    expect(importers(dataDir, 'c/x.h')).toEqual(['c/y.h'])
    expect(dependents(dataDir, 'java/a/Util.java')).toEqual(['java/b/Use.java'])
    expect(dependents(dataDir, 'c/x.h')).toEqual(['c/y.h', 'c/z.c'])
  }, 240000)

  it('FR3060 a Rust use of a name the crate root re-exports leads to the file that declares it, also when a cfg gives the type two declarations; a re-export that loops back leads nowhere', async () => {
    const { dataDir } = await indexedRepo({
      'Cargo.toml': '[package]\nname = "m"\nversion = "0.1.0"\n',
      'src/lib.rs': 'mod map;\nmod set;\npub use crate::map::Map;\npub use crate::loops::Gone;\nmod loops;\n',
      'src/loops.rs': 'pub use crate::loops::Gone;\n',
      'src/map.rs': '#[cfg(feature = "std")]\npub struct Map {\n}\n#[cfg(not(feature = "std"))]\npub struct Map {\n}\n',
      'src/set.rs': 'use super::Map;\nuse super::Gone;\n\npub fn f(_: Map) {}\n',
    })
    // src/lib.rs names it twice, by `mod map;` and by the re-export; set.rs only through the re-export.
    expect(importers(dataDir, 'src/map.rs')).toEqual(['src/lib.rs', 'src/set.rs'])
    expect(importers(dataDir, 'src/loops.rs')).toEqual(['src/lib.rs'])
  }, 240000)

  it('FR3060 every importer row is inferred and says its resolution, and a file nothing imports has none', async () => {
    const { dataDir } = await indexedRepo({ 'c/x.h': 'int x(void);\n', 'c/y.c': '#include "x.h"\nint y(void) { return x(); }\n', 'c/w.h': 'int w(void);\n' })
    const rows = tool(dataDir, 'get_relationships', { path: 'c/x.h', direction: 'in', types: ['imports'] }).data.relationships as Array<Row & { basis: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ resolution: 'candidate', basis: 'inferred', other: { path: 'c/y.c' } })
    expect(importers(dataDir, 'c/w.h')).toEqual([])
    expect(dependents(dataDir, 'c/w.h')).toEqual([])
  }, 240000)
})
