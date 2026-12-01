import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkAdapterMessage } from '../src/core/schemas.js'
import type { InitializeRequest } from '../src/core/generated.js'
import { PROTOCOL_VERSION, typescriptAdapterPath } from '../src/indexer/adapter-host.js'
import { tmpDir } from './helpers.js'

describe('FR263 TypeScript initialize progress', () => {
  it('sends valid log notifications while building a single project and computing its cache units', () => {
    const workspace = tmpDir('pm-ws-')
    const files = Array.from({ length: 128 }, (_, i) => ({
      path: `file-${i}.ts`, language: 'typescript', content_hash: '0'.repeat(64),
    }))
    for (const [i, file] of files.entries()) {
      fs.writeFileSync(path.join(workspace, file.path), `export const value${i} = ${i}\n`)
    }
    fs.writeFileSync(path.join(workspace, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noLib: true } }))
    const params: InitializeRequest = {
      protocol_version: PROTOCOL_VERSION, workspace, analysis_mode: 'no_execution',
      files: [{ path: 'tsconfig.json', language: 'json', content_hash: '0'.repeat(64) }, ...files],
    }
    // Advance the child's monotonic clock at each checkpoint so the test exercises throttling without waiting minutes.
    const clock = 'let now = 0; Object.defineProperty(performance, "now", { value: () => now += 1_000 })'
    const output = execFileSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(clock)}`, typescriptAdapterPath()], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }) + '\n',
      encoding: 'utf8',
      timeout: 15_000,
    })
    const messages = output.trim().split('\n').map((line) => JSON.parse(line))
    const response = messages.pop()
    expect(response.id).toBe(1)
    expect(checkAdapterMessage('adapter-protocol/initialize.response.schema.json', response.result)).toBeUndefined()
    expect(response.result.units).toHaveLength(files.length)
    for (const progress of messages) {
      expect(progress).toMatchObject({ jsonrpc: '2.0', method: 'log' })
      expect(progress).not.toHaveProperty('id')
      expect(checkAdapterMessage('adapter-protocol/log.notification.schema.json', progress.params)).toBeUndefined()
    }
    const progress = messages.map((message) => message.params.message)
    const loading = progress.filter((message) => message === 'Loading TypeScript projects')
    expect(loading.length).toBeGreaterThan(1)
    expect(loading.length).toBeLessThan(files.length)
    expect(progress.filter((message) => message === 'Computing TypeScript cache units').length).toBeGreaterThan(1)
  })
})
