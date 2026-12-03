import { describe, expect, it } from 'vitest'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

// #954: the #if note named every file whose symbols were partial, shell and YAML included. Expectations are hand-written from the files below.
const note = (dataDir: string) => tool(dataDir, 'find_symbols', { text: 'x', envelope: 'full' }).limitations.filter((l) => l.includes('symbols only in part'))
const other = { 'run.sh': '#!/bin/sh\necho hi\n', 'lib.ts': 'export const x = 1\n', 'deploy.yaml': 'a: 1\n' }

describe('FR9980 FR9981 FR9982 the #if limitation names only C# files', () => {
  it('FR9981 a repository with no C# carries no such limitation, whatever else is partial', async () => {
    const { dataDir } = await indexedRepo(other)
    const partial = withSnapshot(dataDir, (db) => db.prepare("select path from file where json_extract(capabilities, '$.symbols') = 'partial'").pluck().all())
    expect(partial.length).toBeGreaterThan(0) // the repro: a non-C# file is partial
    expect(note(dataDir)).toEqual([])
  })

  it('FR9980 beside C# only the file with a skipped region is named', async () => {
    const cs = 'namespace N;\npublic static class C\n{\n    public static int x() => 1;\n#if NEVER_DEFINED\n    public static int Hidden() => 2;\n#endif\n}\n'
    const { dataDir } = await indexedRepo({ ...other, 'N/C.cs': cs })
    const limits = note(dataDir)
    expect(limits).toHaveLength(1)
    expect(limits[0]).toContain('1 indexed file lists symbols only in part')
    expect(limits[0]).toContain('missing, not absent: N/C.cs.')
  })
})
