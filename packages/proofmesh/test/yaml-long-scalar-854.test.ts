import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { redactValues } from '../src/indexer/env-vars.js'
import { deployFacts } from '../../../adapters/syntax/src/deploy.js'
import { parseYaml } from '../../../adapters/syntax/src/openapi.js'
import { indexedRepo, ROOT, withSnapshot } from './helpers.js'

// #854: a block scalar over 1,024 characters, once blanked at capture, left more than 1,024 characters before the next key, which the `yaml`
// package refuses as an implicit key too far from its `:`. Expectations are hand-written from the workflow text below. FR9124 is the traceability entry and changelog line of FR9120 to FR9123.
const json = Array.from({ length: 60 }, (_, i) => `              "k${i}": "v${i}",`).join('\n')
const workflow = `jobs:\n  a:\n    steps:\n      - name: x\n        env:\n          V: |\n            {\n${json}\n              "z": 1\n            }\n        uses: foo/bar@v1 # v9\n`
const compose = `services:\n  web:\n    image: nginx:1\n    environment:\n      V: |\n${json}\n    ports:\n      - "80:80"\n`

const facts = (path: string, text: string) => {
  const failed: string[] = []
  const out = deployFacts([path], { files: new Set([path]), read: () => text, scripts: () => new Set(), fromOutput: () => undefined, partial: () => {}, fail: (f) => { failed.push(f) } })
  return { failed, symbols: out.symbols as Array<{ kind: string; name: string }>, relationships: out.relationships as Array<{ type: string; target?: { external?: { module: string; name: string } } }> }
}
const blanked = (path: string, text: string) => redactValues(path, Buffer.from(text)).toString('utf8')

describe('FR9120 FR9121 FR9122 FR9123 a long block scalar no longer fails a deploy file as invalid_yaml', () => {
  it('FR9120 a key after more than 1,024 characters of blanked text or of comments is read', () => {
    const text = blanked('.github/workflows/long.yml', workflow)
    expect(text.length).toBe(workflow.length)
    expect(text).not.toContain('"k0"')
    expect(() => parseYaml(text)).not.toThrow()
    expect(() => parseYaml(`a: 1\n${'# note\n'.repeat(400)}b: 2\n`)).not.toThrow()
  })

  it('FR9121 the uses: step after the scalar and the service after a long environment value are read', () => {
    const wf = facts('.github/workflows/long.yml', blanked('.github/workflows/long.yml', workflow))
    expect(wf.failed).toEqual([])
    expect(wf.relationships.filter((r) => r.type === 'references').map((r) => r.target?.external)).toEqual([{ module: 'github-actions', name: 'foo/bar@v1' }])
    const dc = facts('svc/compose.yaml', blanked('svc/compose.yaml', compose))
    expect(dc.failed).toEqual([])
    expect(dc.symbols.map((s) => [s.kind, s.name])).toEqual([['service', 'web']])
  })

  it('FR9122 other YAML errors are still refused', () => {
    expect(() => parseYaml('a: [1, 2\n')).toThrow()
    expect(() => parseYaml('a: 1\na: 2\n')).toThrow(/duplicate key/)
    expect(() => parseYaml(`${'k'.repeat(1100)}: v\n`)).toThrow(/1024 chars/)
    expect(facts('svc/compose.yaml', 'services: [\n').failed).toEqual(['svc/compose.yaml'])
  })

  it('FR9120 FR9121 an index of the file reports no failed file', async () => {
    const { dataDir } = await indexedRepo({ '.github/workflows/long.lock.yml': workflow })
    const states = withSnapshot(dataDir, (db) => db.prepare("select disposition from file where path = '.github/workflows/long.lock.yml'").pluck().all())
    expect(states).toEqual(['indexed'])
  })

  it('FR9123 the build adapter is at least version 0.3.1', () => {
    const source = fs.readFileSync(`${ROOT}/adapters/syntax/src/build.ts`, 'utf8')
    const [major, minor, patch] = /^const VERSION = '([\d.]+)'/m.exec(source)![1]!.split('.').map(Number) as [number, number, number]
    expect(major > 0 || minor > 3 || (minor === 3 && patch >= 1)).toBe(true)
  })
})
