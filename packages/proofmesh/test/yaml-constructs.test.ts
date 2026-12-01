import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { fixtureRepo } from './helpers.js'

// #701: valid YAML the deploy and OpenAPI readers refused as invalid_yaml. Expectations are hand-written from fixtures/yaml-constructs.
const repo = fixtureRepo('yaml-constructs')
const files = new Set(fs.readdirSync(repo, { recursive: true, encoding: 'utf8' }).map((f) => f.split(path.sep).join('/')))
const read = (p: string) => { try { return fs.readFileSync(path.join(repo, p), 'utf8') } catch { return undefined } }

async function facts(paths: string[]) {
  const { deployFacts } = await import('../../../adapters/syntax/src/deploy.js')
  const failed: string[] = []
  const out = deployFacts(paths, { files, read, scripts: () => new Set(), fromOutput: () => undefined, partial: () => {}, fail: (f) => { failed.push(f) } })
  return { failed, symbols: out.symbols as Array<{ kind: string; name: string; signature?: string | null }>, relationships: out.relationships as Array<{ type: string; detail: Record<string, string>; target?: unknown }> }
}

describe('FR7300 FR7301 FR7302 FR7303 FR7304 FR7305 valid YAML is read, not failed as invalid_yaml', () => {
  it('FR7300 a run: whose plain scalar starts on the next line is read', async () => {
    const r = await facts(['.github/workflows/next-line.yml'])
    expect(r.failed).toEqual([])
    expect(r.relationships.map((x) => x.detail.command)).toEqual(['make build'])
  })

  it('FR7301 FR7302 a multi-line flow sequence and a plain scalar starting with a dash are read as a compose command', async () => {
    const flow = await facts(['svc/flow/compose.yaml'])
    expect(flow.failed).toEqual([])
    expect(flow.symbols.map((s) => [s.kind, s.name, s.signature])).toEqual([['service', 'db', 'image: example/db:1']])
    const dash = await facts(['svc/dash/compose.yaml'])
    expect(dash.failed).toEqual([])
    expect(dash.symbols.map((s) => s.name)).toEqual(['agent'])
  })

  it('FR7303 an anchor on its own line before a list item, and its alias, are read', async () => {
    const r = await facts(['.github/workflows/anchors.yml'])
    expect(r.failed).toEqual([])
    expect(r.symbols.map((s) => [s.kind, s.name])).toEqual([['job', 'a']])
    expect(r.relationships.map((x) => x.detail.command)).toEqual(['make one'])
  })

  it('FR7304 quoted list items under environment: in a docker-compose.yaml are read, names only', async () => {
    const r = await facts(['svc/docker-compose.yaml'])
    expect(r.failed).toEqual([])
    expect(r.symbols[0]!.signature).toBe('image: example/web:1; environment: MODE, LEVEL')
  })

  it('FR7305 anchors, merge keys, block scalars and a multi-document stream parse', async () => {
    const merge = await facts(['svc/merge/compose.yaml'])
    expect(merge.failed).toEqual([])
    expect(merge.symbols.map((s) => [s.name, s.signature])).toEqual([['one', 'environment: TOKEN'], ['two', 'image: example/two:2']])
    const multi = await facts(['svc/multi/compose.yaml'])
    expect(multi.failed).toEqual([])
    expect(multi.symbols.map((s) => s.name)).toEqual(['first'])
  })

  it('FR7305 YAML that is genuinely invalid is still reported', async () => {
    const r = await facts(['svc/bad/compose.yaml'])
    expect(r.failed).toEqual(['svc/bad/compose.yaml'])
  })

  it('FR7305 parseYaml keeps flow collections, aliases and block scalars as nodes, and refuses duplicate keys and undefined aliases', async () => {
    const { parseYaml } = await import('../../../adapters/syntax/src/openapi.js')
    const root = parseYaml('a: &x [1, 2]\nb: *x\nc: |\n  text\nd: {k: v}\ne: 3.0\n')
    expect(root.members!.map((m) => [m.key, m.value.kind, m.value.value])).toEqual([['a', 'array', undefined], ['b', 'other', undefined], ['c', 'other', undefined], ['d', 'object', undefined], ['e', 'string', '3.0']])
    expect(() => parseYaml('a: 1\na: 2\n')).toThrow(/duplicate key "a"/)
    expect(() => parseYaml('a: *nope\n')).toThrow(/undefined alias \*nope/)
    expect(parseYaml('---\na: 1\n---\nb: 2\n').members!.map((m) => m.key)).toEqual(['a'])
  })
})
