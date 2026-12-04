import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, indexedRepo, tmpDir, withSnapshot } from './helpers.js'

// #1066: a mapped type's properties come in its key union's order and the checker truncated before sorting, both in the order the checker
// created literal types over the whole program. x.ts creates them in another order in one of the two repositories. FR10814 is the trace.
const keys = Array.from({ length: 40 }, (_, i) => `'k${String(i + 1).padStart(2, '0')}'`)
const repo = (fx: string) => ({
  'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2022","moduleResolution":"bundler"}}\n',
  'a.ts': 'export interface A { z: number; b: string; a: number; c: boolean }\n',
  'x.ts': `export declare function fx(): ${fx}\n`,
  'y.ts': [
    "import type { A } from './a'",
    "export declare function fm(p: { [K in Exclude<keyof A, 'z'>]: A[K] }): void",
    "declare const picked: { [K in Exclude<keyof A, 'z'>]: A[K] }",
    'export function fs() { return { ...picked, d: 1 } }',
    'export declare function fd(p: { b: string; a: number }): void',
    `export declare function fu(p: ${keys.join(' | ')}): void`,
    '',
  ].join('\n'),
})
const signatures = async (fx: string) => {
  const { dataDir } = await indexedRepo(repo(fx))
  return withSnapshot(dataDir, (db) => db.prepare("select name, signature from symbol where qualified_name like 'y:%' and kind = 'function' order by name").all()) as Array<{ name: string; signature: string }>
}

describe('#1066 TypeScript signatures print mapped types and truncated unions in a fixed order', () => {
  it('FR10810 FR10811 FR10812 an unchanged file prints the same signatures whatever order another file creates literal types in', async () => {
    const before = await signatures('number'), after = await signatures(`'c' | 'b' | 'a' | ${[...keys].reverse().join(' | ')}`)
    expect(after).toEqual(before)
    const by = Object.fromEntries(before.map((s) => [s.name, s.signature]))
    // FR10810: a mapped type's properties by name.
    expect(by.fm).toBe('fm(p: { a: number; b: string; c: boolean; }): void')
    // FR10810: and those of a type literal that spreads one.
    expect(by.fs).toBe('fs(): { a: number; b: string; c: boolean; d: number; }')
    // FR10811: a type literal the source declares keeps its declaration order.
    expect(by.fd).toBe('fd(p: { b: string; a: number; }): void')
    // FR10812: a long union is truncated after its members are sorted, so the first and last kept are the first and last by text.
    expect(by.fu).toMatch(/^fu\(p: "k01" \| "k02" \| .* \| \.\.\. \d+ more \.\.\. \| "k40"\): void$/)
  }, 300000)

  it('FR10813 a one-edit index that replays y.ts from the store seals what a clean index of the same tree seals', () => {
    const dir = tmpDir('pm-1066-')
    const write = (files: Record<string, string>) => { for (const [p, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, p), text) }
    const fresh = () => { const d = tmpDir(); for (const args of [['init'], ['repo', 'add', dir]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
    const index = (d: string) => { const r = cli(['--data-dir', d, 'index', dir]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+)/.exec(r.stdout)![1]! }
    const dump = (d: string, id: string) => cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]).stdout
    write(repo('number'))
    const warm = fresh()
    index(warm)
    // x.ts now creates the literal types first, in reverse; y.ts is unchanged, so the warm index replays its stored answers.
    write({ 'x.ts': repo(`'c' | 'b' | 'a' | ${[...keys].reverse().join(' | ')}`)['x.ts']! })
    const cold = fresh(), was = index(warm), clean = index(cold)
    expect(was).toBe(clean)
    expect(dump(warm, was)).toBe(dump(cold, clean))
  }, 300000)
})
