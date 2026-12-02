import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { startMetrics } from '../src/indexer/metrics.js'
import { createStagingStore } from '../src/meshstore/snapshot.js'
import { tmpDir } from './helpers.js'

// Files of 200 KB, three of them: more than a pipe holds, so a pipe fed from a host that never yields would starve the process.
function setup(script: string) {
  const dir = tmpDir(), seen = path.join(dir, 'seen.txt'), entry = path.join(dir, 'metrics.mjs')
  fs.writeFileSync(entry, script.replaceAll('SEEN', JSON.stringify(seen)))
  const db = createStagingStore(path.join(dir, 'staging', 'facts.db')), store = new EvidenceStore(dir)
  const insertFile = db.prepare("insert into file (id, path, content_hash, size, language, disposition, capabilities) values (?, ?, ?, ?, 'csharp', 'indexed', '{}')")
  const insertSpan = db.prepare("insert into symbol (id, file_id, kind, name, qualified_name, start_byte, end_byte, start_line, end_line, stable_key, evidence_id) values (?, ?, 'method', ?, ?, 0, ?, 1, 1, ?, 'evidence')")
  for (const name of ['a', 'b', 'c']) {
    const source = Buffer.from(`int ${name}() { return 1; }\n${'// padding\n'.repeat(20_000)}`)
    insertFile.run(name, `${name}.cs`, store.put(source), source.length)
    insertSpan.run(name, name, name, name, 20, name)
  }
  return { dir, seen, entry, db, store }
}
const answering = `
  import fs from 'node:fs'
  import readline from 'node:readline'
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const { path, spans } = JSON.parse(line)
    fs.appendFileSync(SEEN, path + '\\n')
    console.log(JSON.stringify({ path, metrics: { [spans[0].id]: [1, 1, 1, 0, 0] } }))
  })
`
const silent = `
  import fs from 'node:fs'
  import readline from 'node:readline'
  readline.createInterface({ input: process.stdin }).on('line', () => { fs.writeFileSync(SEEN, 'started'); setInterval(() => {}, 1000) })
`
const made = (scratch: string) => fs.readdirSync(scratch).filter((n) => n.startsWith('pm-metrics-'))

describe('FR8800 FR8801 FR8802 the metrics process is fed through files (#820)', () => {
  it('FR8800 counts every file while the host holds its thread and never yields, and finish() writes the counts', async () => {
    const { seen, entry, db, store } = setup(answering)
    try {
      const measuring = startMetrics(db, store, undefined, entry)
      // The host's thread is blocked, as it is in the write stages: nothing is read from or written to a pipe meanwhile.
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && !(fs.existsSync(seen) && fs.readFileSync(seen, 'utf8') === 'a.cs\nb.cs\nc.cs\n')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      expect(fs.readFileSync(seen, 'utf8')).toBe('a.cs\nb.cs\nc.cs\n')
      const progress: Array<[number, number]> = []
      expect(await measuring.finish((done, total) => progress.push([done, total]))).toEqual([])
      expect(progress.at(-1)).toEqual([3, 3])
      expect(db.prepare('select id, lines, cyclomatic from symbol order by id').all()).toEqual([{ id: 'a', lines: 1, cyclomatic: 1 }, { id: 'b', lines: 1, cyclomatic: 1 }, { id: 'c', lines: 1, cyclomatic: 1 }])
    } finally { db.close() }
  })

  it('FR8801 keeps the files in a directory for the current user alone, and removes it once the process has closed, finished or stopped', async () => {
    const saved = process.env.TMPDIR, scratch = tmpDir()
    process.env.TMPDIR = scratch
    try {
      const done = setup(answering)
      try {
        const measuring = startMetrics(done.db, done.store, undefined, done.entry)
        const [dirName] = made(scratch)
        expect(dirName).toBeDefined()
        expect(fs.statSync(path.join(scratch, dirName!)).mode & 0o777).toBe(0o700)
        await measuring.finish()
        expect(made(scratch)).toEqual([])
      } finally { done.db.close() }

      const hung = setup(silent)
      try {
        const measuring = startMetrics(hung.db, hung.store, undefined, hung.entry)
        for (let i = 0; i < 200 && !fs.existsSync(hung.seen); i++) await sleep(50)
        expect(made(scratch)).toHaveLength(1)
        measuring.stop()
        expect(await measuring.finish()).toEqual(['a.cs', 'b.cs', 'c.cs'])
        expect(made(scratch)).toEqual([])
      } finally { hung.db.close() }
    } finally {
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
    }
  })
})
