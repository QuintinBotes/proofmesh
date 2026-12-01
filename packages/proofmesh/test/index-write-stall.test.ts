import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { startMetrics } from '../src/indexer/metrics.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { lockHolder } from '../src/meshstore/index-lock.js'
import { createStagingStore } from '../src/meshstore/snapshot.js'
import { CLI, cli, tmpDir } from './helpers.js'

async function until(ready: () => boolean, polls = 200): Promise<boolean> {
  for (let i = 0; i < polls && !ready(); i++) await sleep(50)
  return ready()
}

describe('FR2300 FR2301 FR265 FR274 metrics during a large index (#534)', () => {
  it('sends captured files no further ahead than its window (here one file) and keeps completed metrics when a silent worker ignores SIGTERM', async () => {
    const dir = tmpDir(), marker = path.join(dir, 'worker.pid'), entry = path.join(dir, 'metrics.mjs')
    fs.writeFileSync(entry, `
      import fs from 'node:fs'
      import readline from 'node:readline'
      process.on('SIGTERM', () => {})
      readline.createInterface({ input: process.stdin }).on('line', (line) => {
        const { path, spans } = JSON.parse(line)
        if (path === 'a.cs') console.log(JSON.stringify({ path, metrics: { [spans[0].id]: [1, 1, 1, 0, 0] } }))
        else {
          fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid))
          setInterval(() => {}, 1000)
        }
      })
    `)
    const db = createStagingStore(path.join(dir, 'staging', 'facts.db')), store = new EvidenceStore(dir)
    const insertFile = db.prepare("insert into file (id, path, content_hash, size, language, disposition, capabilities) values (?, ?, ?, ?, 'csharp', 'indexed', '{}')")
    const insertSpan = db.prepare("insert into symbol (id, file_id, kind, name, qualified_name, start_byte, end_byte, start_line, end_line, stable_key, evidence_id) values (?, ?, 'method', ?, ?, 0, ?, 1, 1, ?, 'evidence')")
    const hashes = ['a', 'b', 'c'].map((name) => {
      const source = Buffer.from(`int ${name}() { return 1; }\n`)
      const hash = store.put(source)
      insertFile.run(name, `${name}.cs`, hash, source.length)
      insertSpan.run(name, name, name, name, source.length - 1, name)
      return hash
    })
    const read = vi.spyOn(store, 'read'), progress = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // A window of one byte: a file is sent once the one before is answered.
    const metrics = startMetrics(db, store, undefined, entry, undefined, 1).finish(progress)
    let completed = false
    void metrics.then(() => { completed = true }, () => { completed = true })
    try {
      expect(await until(() => fs.existsSync(marker))).toBe(true)
      expect(read.mock.calls.map(([hash]) => hash)).toEqual(hashes.slice(0, 2))
      expect(progress).toHaveBeenCalledWith(0, 3)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await until(() => completed)).toBe(true)
      expect(await metrics).toEqual(['b.cs', 'c.cs'])
      expect(db.prepare('select id, lines from symbol order by id').all()).toEqual([{ id: 'a', lines: 1 }, { id: 'b', lines: null }, { id: 'c', lines: null }])
    } finally {
      if (!completed && fs.existsSync(marker)) {
        try { process.kill(Number(fs.readFileSync(marker, 'utf8')), 'SIGKILL') } catch { /* worker has exited */ }
      }
      vi.useRealTimers()
      await metrics.catch(() => {})
      db.close()
    }
  })
})

describe('FR3700 metrics are counted while the index writes the stages before them (#624)', () => {
  it('sends the files within its window when it starts, before finish() is asked, and finish() writes their counts', async () => {
    const dir = tmpDir(), seen = path.join(dir, 'seen.txt'), entry = path.join(dir, 'metrics.mjs')
    fs.writeFileSync(entry, `
      import fs from 'node:fs'
      import readline from 'node:readline'
      readline.createInterface({ input: process.stdin }).on('line', (line) => {
        const { path, spans } = JSON.parse(line)
        fs.appendFileSync(${JSON.stringify(seen)}, path + '\\n')
        console.log(JSON.stringify({ path, metrics: { [spans[0].id]: [1, 1, 1, 0, 0] } }))
      })
    `)
    const db = createStagingStore(path.join(dir, 'staging', 'facts.db')), store = new EvidenceStore(dir)
    const insertFile = db.prepare("insert into file (id, path, content_hash, size, language, disposition, capabilities) values (?, ?, ?, ?, 'csharp', 'indexed', '{}')")
    const insertSpan = db.prepare("insert into symbol (id, file_id, kind, name, qualified_name, start_byte, end_byte, start_line, end_line, stable_key, evidence_id) values (?, ?, 'method', ?, ?, 0, ?, 1, 1, ?, 'evidence')")
    for (const name of ['a', 'b', 'c']) {
      const source = Buffer.from(`int ${name}() { return 1; }\n`)
      insertFile.run(name, `${name}.cs`, store.put(source), source.length)
      insertSpan.run(name, name, name, name, source.length - 1, name)
    }
    try {
      const measuring = startMetrics(db, store, undefined, entry)
      // Nothing waits on the process yet: it has every file, as it would while the index writes doc comments and body hashes.
      expect(await until(() => fs.existsSync(seen) && fs.readFileSync(seen, 'utf8') === 'a.cs\nb.cs\nc.cs\n')).toBe(true)
      expect(await measuring.finish()).toEqual([])
      expect(db.prepare('select id, lines from symbol order by id').all()).toEqual([{ id: 'a', lines: 1 }, { id: 'b', lines: 1 }, { id: 'c', lines: 1 }])
    } finally { db.close() }
  })
})

describe('FR268 FR840 the CLI stops a blocked index host (#534)', () => {
  it('ends a host blocked in write on SIGTERM, records the reason and publishes no snapshot', async () => {
    const dir = tmpDir(), repo = tmpDir(), entry = path.join(dir, 'entry.mjs')
    fs.writeFileSync(path.join(repo, 'test.ts'), 'export function answer() { return 42 }\n')
    expect(cli(['--data-dir', dir, 'init']).status).toBe(0)
    const added = cli(['--data-dir', dir, 'repo', 'add', repo])
    expect(added.status).toBe(0)
    const id = added.stdout.trim()
    fs.writeFileSync(entry, `
      import { main } from ${JSON.stringify(pathToFileURL(path.resolve(path.dirname(CLI), '../dist/cli.mjs')).href)}
      if (process.env.PROOFMESH_INDEX_HOST) {
        const write = process.stderr.write.bind(process.stderr)
        process.stderr.write = (chunk, ...args) => {
          const result = write(chunk, ...args)
          if (/^\\[.*?\\] write\\b/.test(chunk)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25_000)
          return result
        }
      }
      process.exitCode = await main(process.argv.slice(2))
    `)
    const outer = spawn(process.execPath, [entry, '--data-dir', dir, 'index', id], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = '', exit: number | null | undefined, host: number | undefined
    outer.stderr.on('data', (chunk) => { stderr += chunk })
    const closed = new Promise<void>((resolve) => outer.on('close', (code) => { exit = code; resolve() }))
    try {
      expect(await until(() => stderr.includes('] write') || exit !== undefined), stderr).toBe(true)
      host = lockHolder(dir, id)?.pid
      expect(host).toEqual(expect.any(Number))
      outer.kill('SIGTERM')
      expect(await until(() => exit !== undefined), stderr).toBe(true)
      expect(exit).toBe(143)
      expect(lockHolder(dir, id)).toBeUndefined()
      const catalog = Catalog.open(dir)
      try {
        expect(catalog.lastJob(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('SIGTERM') })
        expect(catalog.currentSnapshot(id)).toBeUndefined()
      } finally { catalog.close() }
    } finally {
      if (exit === undefined) {
        if (host) {
          try { process.kill(host, 'SIGKILL') } catch { /* host has exited */ }
        }
        outer.kill('SIGKILL')
      }
      await closed
    }
  })
})
