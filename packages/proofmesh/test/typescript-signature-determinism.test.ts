import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

const files = {
  'src/exec.ts': 'export const run = (cmd: string): number => cmd.length\n',
  'tests/load.test.ts': [
    "export function load(mocks: object): Promise<typeof import('../src/exec')> { return import('../src/exec') }",
    "export class Loader { load(mocks: object): Promise<typeof import('../src/exec')> { return import('../src/exec') } }",
    '',
  ].join('\n'),
  'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2022","moduleResolution":"bundler"}}\n',
}

describe('FR1249 a signature does not name the staging directory the index ran in', () => {
  it('FR1249 scenario 1: two indexes of one repository print the same signature for a type of another module', async () => {
    const signatures = []
    for (let i = 0; i < 2; i++) {
      const { dataDir } = await indexedRepo(files)
      signatures.push(withSnapshot(dataDir, (db) => db.prepare("select qualified_name, signature from symbol where name = 'load' order by qualified_name").all()))
    }
    expect(signatures[0]).toHaveLength(2)
    expect(signatures[1]).toEqual(signatures[0])
    for (const s of signatures[0] as Array<{ signature: string }>) expect(s.signature).toContain('typeof import("src/exec")')
  }, 120000)
})
