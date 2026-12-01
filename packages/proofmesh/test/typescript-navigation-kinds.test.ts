import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { InitializeRequest } from '../src/core/generated.js'
import { PROTOCOL_VERSION, typescriptAdapterPath } from '../src/indexer/adapter-host.js'
import { tmpDir } from './helpers.js'

// FR6500 (#687): the adapter builds a node's navigation key only for the kinds that navigate, and lists the same declarations as before.
describe('FR6500 FR6501 TypeScript navigation declarations by node kind', () => {
  it('lists every navigable kind once, a parameter only when it is a property, and nothing for any other node', () => {
    const workspace = tmpDir('pm-ws-')
    fs.writeFileSync(path.join(workspace, 'dep.ts'), 'export const dep = 1\nexport default dep\n')
    fs.writeFileSync(path.join(workspace, 'main.ts'), [
      "import def, { dep } from './dep'",
      "import * as all from './dep'",
      'export enum Colour { Red, Green }',
      'export interface Shape { area(): number; label: string; [key: string]: unknown }',
      'export type Point = { x: number }',
      'export class Box implements Shape {',
      '  label = "box";',
      '  [key: string]: unknown',
      '  constructor(private readonly side: number, plain: number) { void plain }',
      '  area(): number { return this.side * this.side + dep + def + all.dep }',
      '}',
      'export function make(size: number): Box { const local = size; return new Box(local, 0) }',
      'export const made = make(2)',
      '',
    ].join('\n'))
    const files = ['dep.ts', 'main.ts'].map((p) => ({ path: p, language: 'typescript', content_hash: '0'.repeat(64) }))
    const params: InitializeRequest = { protocol_version: PROTOCOL_VERSION, workspace, analysis_mode: 'no_execution', files }
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params },
      { jsonrpc: '2.0', id: 2, method: 'analyze', params: { paths: ['main.ts'] } },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n'
    const output = execFileSync(process.execPath, [typescriptAdapterPath()], { input, encoding: 'utf8', timeout: 15_000 })
    const reply = output.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2)
    const navigation = reply.result.file_results[0].navigation_declarations as Array<{ kind: string; name: string; symbol?: string }>
    expect(navigation.map((n) => `${n.kind} ${n.name}${n.symbol ? '' : ' (no symbol)'}`)).toEqual([
      'import_alias def (no symbol)',
      'import_alias dep (no symbol)',
      'import_alias all (no symbol)',
      'enum Colour',
      'enum_member Red (no symbol)',
      'enum_member Green (no symbol)',
      'interface Shape',
      'method area',
      'property label',
      'index_signature key: string (no symbol)',
      'type_alias Point',
      'property x',
      'class Box',
      'property label',
      'index_signature key: string (no symbol)',
      'property side',
      'method area',
      'function make',
      'variable made',
    ])
  })
})
