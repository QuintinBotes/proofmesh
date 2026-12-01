import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT, tmpDir } from './helpers.js'

const check = (root?: string) => spawnSync(process.execPath, [path.join(ROOT, 'policy', 'check-traceability.mjs'), ...(root ? [root] : [])], { encoding: 'utf8' })

describe('FR3247 pnpm check:traceability fails a requirement number the spec defines more than once (#651)', () => {
  it('FR3247 passes on this repository, and names each duplicated definition in a copy of the spec', () => {
    const r = check()
    expect(r.status, r.stderr).toBe(0)
    const root = tmpDir('pm-traceability-policy-')
    fs.mkdirSync(path.join(root, 'policy'))
    fs.mkdirSync(path.join(root, 'specs', '001-proofmesh-foundation'), { recursive: true })
    const manual = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`A${i + 1}`, 'x']))
    fs.writeFileSync(path.join(root, 'policy', 'traceability.json'), JSON.stringify({ items: {}, manual }))
    const spec = (lines: string[]) => fs.writeFileSync(path.join(root, 'specs', '001-proofmesh-foundation', 'spec.md'), lines.join('\n') + '\n')
    spec(['- FR1: a requirement.', '- FR2: another.'])
    expect(check(root).status).toBe(0)
    spec(['- FR1: a requirement.', '- FR2: another.', '- FR1: the same number again.', '- FR1: and a third time.', '- FR2: twice.'])
    const dup = check(root)
    expect(dup.status).toBe(1)
    expect(dup.stderr.trim().split('\n')).toEqual(['FR1 is defined 3 times in the spec', 'FR2 is defined 2 times in the spec'])
  })
})
