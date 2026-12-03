import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #687: the checker prints union members in the order their types were created over the whole program. FR9313 is the trace of FR9310 to FR9312.
const repo = (fx: string) => ({
  'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2022","moduleResolution":"bundler"}}\n',
  'a.ts': 'export interface A { a: number }\nexport interface B { b: number }\n',
  'x.ts': `import type { A, B } from './a'\nexport declare function fx(): ${fx}\n`,
  'y.ts': [
    "import type { A, B } from './a'",
    'export declare function fy(): A | B',
    "export declare function fl(p: 10 | 9 | -1 | 'b' | 'a' | null | undefined): Array<'z' | 'y'> | undefined",
    'export declare function fi(): (B & A) | { k: B | A }',
    '',
  ].join('\n'),
})
const signatures = async (fx: string) => {
  const { dataDir } = await indexedRepo(repo(fx))
  return withSnapshot(dataDir, (db) => db.prepare("select name, signature from symbol where qualified_name like 'y:%' and kind = 'function' order by name").all()) as Array<{ name: string; signature: string }>
}

describe('#687 TypeScript signatures print union and intersection members in a fixed order', () => {
  it('FR9310 FR9311 FR9312 an unchanged file prints the same signatures whatever another file declares', async () => {
    const before = await signatures('B'), after = await signatures('A')
    expect(after).toEqual(before)
    const by = Object.fromEntries(before.map((s) => [s.name, s.signature]))
    // FR9310: members by printed text, not by creation order (x.ts's B made B first).
    expect(by.fy).toBe('fy(): A | B')
    // FR9311: numeric literals by value first, null and undefined last, at every level.
    expect(by.fl).toBe('fl(p: -1 | 9 | 10 | "a" | "b" | null | undefined): ("y" | "z")[] | undefined')
    // FR9312: intersections too, nested in a union and in a type literal.
    expect(by.fi).toBe('fi(): (A & B) | { k: A | B; }')
  }, 300000)
})
