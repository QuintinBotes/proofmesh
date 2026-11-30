#!/usr/bin/env node
// The optional embeddings extension (#435). Registered with
//   proofmesh extension add packages/proofmesh-embeddings/index.mjs --adapter embeddings
// and run by the core as a child process, never imported: `install <dataDir>` downloads the model (the only network use), and `rank`
// reads {dataDir, query, docs: [{id, text}], limit} on stdin and writes the `limit` best [{id, score}] to stdout. Search only (FR023).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Tokenizer } from '@huggingface/tokenizers'
import * as ort from 'onnxruntime-node'

// Xenova/all-MiniLM-L6-v2 (Apache-2.0), the 8-bit ONNX build of sentence-transformers/all-MiniLM-L6-v2: 22 M parameters, 23 MB on disk.
const REVISION = '751bff37182d3f1213fa05d7196b954e230abad9'
const MODEL = { file: 'model_quantized.onnx', maxTokens: 256, batch: 16 }
const FILES = {
  'tokenizer.json': { path: 'tokenizer.json', sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0' },
  'tokenizer_config.json': { path: 'tokenizer_config.json', sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3' },
  'model_quantized.onnx': { path: 'onnx/model_quantized.onnx', sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1' },
}
/** Opens the model in `dir`; embed(texts) -> one unit-length Float32Array per text. */
async function openModel(dir, model) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
  const tok = new Tokenizer(read('tokenizer.json'), fs.existsSync(path.join(dir, 'tokenizer_config.json')) ? read('tokenizer_config.json') : {})
  const session = await ort.InferenceSession.create(path.join(dir, model.file), { logSeverityLevel: 3 })
  const wants = new Set(session.inputNames)
  async function embed(texts) {
    const out = []
    for (let i = 0; i < texts.length; i += model.batch) {
      const enc = texts.slice(i, i + model.batch).map((t) => tok.encode(t).ids.slice(0, model.maxTokens))
      const n = Math.max(...enc.map((e) => e.length)), b = enc.length
      const ids = new BigInt64Array(b * n), mask = new BigInt64Array(b * n)
      enc.forEach((e, r) => e.forEach((id, c) => { ids[r * n + c] = BigInt(id); mask[r * n + c] = 1n }))
      const feeds = { input_ids: new ort.Tensor('int64', ids, [b, n]), attention_mask: new ort.Tensor('int64', mask, [b, n]) }
      if (wants.has('token_type_ids')) feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(b * n), [b, n])
      const hidden = (await session.run(feeds))[session.outputNames[0]]
      const d = hidden.dims[2]
      for (let r = 0; r < b; r++) {
        const v = new Float32Array(d)
        for (let c = 0; c < enc[r].length; c++) for (let k = 0; k < d; k++) v[k] += hidden.data[(r * n + c) * d + k] // mean pooling; the norm below makes the divisor moot
        let norm = 0
        for (let k = 0; k < d; k++) norm += v[k] * v[k]
        norm = Math.sqrt(norm) || 1
        for (let k = 0; k < d; k++) v[k] /= norm
        out.push(v)
      }
    }
    return out
  }
  return { embed }
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const home = (dataDir) => path.join(dataDir, 'embeddings')

async function install(dataDir) {
  const dir = path.join(home(dataDir), 'model')
  fs.mkdirSync(dir, { recursive: true })
  console.log(`Downloading Xenova/all-MiniLM-L6-v2 at ${REVISION.slice(0, 7)} (about 24 MB, Apache-2.0) into ${dir}. This is the only time the extension uses the network.`)
  for (const [name, f] of Object.entries(FILES)) {
    const dest = path.join(dir, name)
    if (fs.existsSync(dest) && sha256(fs.readFileSync(dest)) === f.sha256) continue
    const res = await fetch(`https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/${REVISION}/${f.path}`)
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`)
    const bytes = Buffer.from(await res.arrayBuffer())
    if (sha256(bytes) !== f.sha256) throw new Error(`${name} does not match its pinned sha256`)
    fs.writeFileSync(dest, bytes)
  }
  console.log('Model installed. Query-time ranking reads it from disk and uses no network.')
}

async function rank(dataDir, query, docs, limit) {
  const { DatabaseSync } = await import('node:sqlite')
  const model = await openModel(path.join(home(dataDir), 'model'), MODEL)
  // shortcut: vectors are cached by text and model revision and never pruned; delete embeddings/vectors.db to reclaim the space.
  const db = new DatabaseSync(path.join(home(dataDir), 'vectors.db'))
  db.exec('create table if not exists vec (key text primary key, v blob not null) strict')
  const get = db.prepare('select v from vec where key = ?'), put = db.prepare('insert or replace into vec (key, v) values (?, ?)')
  const keys = docs.map((d) => sha256(REVISION + d.text))
  const vecs = keys.map((k) => { const r = get.get(k); return r && new Float32Array(r.v.buffer.slice(r.v.byteOffset, r.v.byteOffset + r.v.byteLength)) })
  const todo = vecs.flatMap((v, i) => (v ? [] : [i])).sort((a, b) => docs[a].text.length - docs[b].text.length)
  db.exec('begin')
  for (let i = 0; i < todo.length; i += 256) {
    const part = todo.slice(i, i + 256)
    ;(await model.embed(part.map((j) => docs[j].text))).forEach((v, k) => { vecs[part[k]] = v; put.run(keys[part[k]], new Uint8Array(v.buffer)) })
  }
  db.exec('commit')
  db.close()
  const [q] = await model.embed([query])
  const score = (v) => { let s = 0; for (let k = 0; k < q.length; k++) s += v[k] * q[k]; return s }
  return vecs.map((v, i) => ({ id: docs[i].id, score: score(v) })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, limit)
}

const [, , cmd, arg] = process.argv
if (cmd === 'install' && arg) await install(arg)
else if (cmd === 'rank') {
  const { dataDir, query, docs, limit } = JSON.parse(fs.readFileSync(0, 'utf8'))
  process.stdout.write(JSON.stringify(await rank(dataDir, query, docs, limit)))
} else { console.error('usage: index.mjs install <dataDir> | rank (JSON on stdin)'); process.exit(2) }
