import { createRequire } from 'node:module'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #963: expectations are hand-written from the synthetic catalog below. FR10090 to FR10093 are the spec entries.
const A = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: a
spec:
  type: service
  lifecycle: "production; title: Payments"
  owner: team-a
`
const B = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: b
  title: "Payments; Legacy"
  annotations:
    backstage.io/source-location: 'dir:b; title: spoof "x"'
spec:
  type: service
  lifecycle: production
  owner: team-b
`
const C = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: c
  title: Plain, Title
spec:
  type: service
  lifecycle: production
  owner: team-c
`

/** Reads a signature back: fields split at `; ` outside a JSON string, a value written as a JSON string is decoded. */
function parseSignature(sig: string): Record<string, string> {
  const out: Record<string, string> = {}
  let i = 0
  while (i < sig.length) {
    const colon = sig.indexOf(': ', i), key = sig.slice(i, colon)
    i = colon + 2
    let value: string
    if (sig[i] === '"') {
      let j = i + 1
      while (sig[j] !== '"') j += sig[j] === '\\' ? 2 : 1
      value = JSON.parse(sig.slice(i, j + 1)) as string
      i = j + 1
    } else {
      const end = sig.indexOf('; ', i)
      value = sig.slice(i, end < 0 ? sig.length : end)
      i = end < 0 ? sig.length : end
    }
    out[key] = value
    i += 2
  }
  return out
}

describe('FR10090 FR10091 FR10092 a Backstage signature reads back without ambiguity', () => {
  it('FR10090 FR10091 FR10092 a value with "; " or "key: " is quoted, so lifecycle never reads as a title; plain values are unchanged', async () => {
    const { dataDir } = await indexedRepo({ 'a/catalog-info.yaml': A, 'b/catalog-info.yaml': B, 'c/catalog-info.yaml': C })
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select qualified_name, signature from symbol where qualified_name like 'component:%' order by qualified_name").all() as Array<{ qualified_name: string; signature: string }>
      const by = Object.fromEntries(rows.map((r) => [r.qualified_name, r.signature]))
      expect(by['component:default/a']).toBe('kind: Component; type: service; lifecycle: "production; title: Payments"; location: a')
      expect(by['component:default/c']).toBe('kind: Component; type: service; lifecycle: production; location: c; title: Plain, Title')
      expect(parseSignature(by['component:default/a']!)).toEqual({ kind: 'Component', type: 'service', lifecycle: 'production; title: Payments', location: 'a' })
      expect(parseSignature(by['component:default/b']!)).toEqual({ kind: 'Component', type: 'service', lifecycle: 'production', location: 'dir:b; title: spoof "x"', title: 'Payments; Legacy' })
      expect(parseSignature(by['component:default/c']!)).toMatchObject({ location: 'c', title: 'Plain, Title' })
    })
  }, 240000)
})

describe('FR10093 the build adapter is at least 0.3.10', () => {
  it('FR10093 the build adapter reports 0.3.10 or later', () => {
    const dist = path.dirname(createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax'))
    const out = spawnSync(process.execPath, [path.join(dist, 'build.mjs')], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspace: dist, files: [] } }) + '\n', encoding: 'utf8', timeout: 20000 })
    const [a, b, c] = (JSON.parse(out.stdout.split('\n')[0]!) as { result: { adapter: { version: string } } }).result.adapter.version.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c!).toBeGreaterThanOrEqual(3010)
  })
})
