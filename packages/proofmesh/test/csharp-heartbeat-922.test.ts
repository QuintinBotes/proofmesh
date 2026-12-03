import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ROOT } from './helpers.js'

// FR9810 is proven by adapters/csharp/test/AdapterUnitTests.cs; FR9812 is checked by check:traceability.
describe('FR9811 the C# adapter version reflects the heartbeat thread (#922)', () => {
  it('the C# adapter is version 0.1.19 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1019)
  })
})
