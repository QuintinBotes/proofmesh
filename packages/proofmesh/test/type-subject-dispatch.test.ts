import { describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool, withSnapshot } from './helpers.js'

// FR3114: a type that extends or implements another is a subtype of it. A reference to the supertype is no use of the subtype, so asking who uses
// the subtype does not list the references to what it extends (dispatch reaches a member through its interface, never a type through its base).
describe('FR3114 who uses a type does not list the uses of the types it extends', () => {
  it('FR3114 the users of a class that implements an interface are the code that names the class, not the code that names the interface', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': '{"name":"t","version":"1.0.0"}',
      'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"es2022","module":"esnext"},"include":["*.ts"]}',
      'a.ts': 'export interface A { x: number }\nexport class C implements A { x = 1 }\nexport function useA(a: A): number { return a.x }\nexport function useC(c: C): number { return c.x }\n',
    })
    const users = (name: string) => withSnapshot(dataDir, () => (tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, name), direction: 'in', types: ['references'] }).data as unknown as { relationships: Array<{ other: { qualified_name: string }; via?: unknown }> }).relationships)
    // useA names A, not C: it is no user of C because C implements A.
    expect(users('a:C').map((r) => r.other.qualified_name)).toEqual(expect.not.arrayContaining(['a:useA']))
    expect(users('a:C').map((r) => r.other.qualified_name)).toContain('a:useC')
    expect(users('a:C').filter((r) => r.via)).toEqual([])
  })
})
