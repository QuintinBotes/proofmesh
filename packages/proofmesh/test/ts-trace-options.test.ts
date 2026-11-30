import { describe, expect, it } from 'vitest'
import { indexedRepo, rows, withSnapshot } from './helpers.js'

describe('TypeScript tsconfig options that print', () => {
  it('#481 a traceResolution tsconfig does not take the adapter down; a call still resolves', async () => {
    const { dataDir } = await indexedRepo({
      'a.ts': "import { b } from './b'\nexport function a() { return b() }\n",
      'b.ts': 'export function b() { return 1 }\n',
      'tsconfig.json': '{"compilerOptions":{"traceResolution":true,"extendedDiagnostics":true,"listFiles":true,"explainFiles":true}}',
    })
    withSnapshot(dataDir, db => {
      expect(rows(db, 'calls').find(r => r.from === 'a:a' && r.to === 'b:b')).toBeTruthy()
    })
  }, 120_000)
})
