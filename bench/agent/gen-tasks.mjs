// Writes bench/agent/tasks.json: 30 questions on the pinned parity fixture (TypeORM src/ @ 3d55188c), each with its truth taken
// from the TypeScript checker (bench/graph-bench/truth.mjs), so no tool under test supplies a truth.
//   node bench/agent/gen-tasks.mjs <fixture-dir>
// Selection is deterministic: candidates with 3..12 answer files, ordered by a hash of their id, first N per kind.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const fix = path.resolve(process.argv[2] ?? '')
const out = path.join(os.tmpdir(), `agent-truth-${process.pid}.json`)
const r = spawnSync('node', [path.join(import.meta.dirname, '..', 'graph-bench', 'truth.mjs'), fix, out], { encoding: 'utf8' })
if (r.status !== 0) throw new Error(r.stderr)
const T = JSON.parse(fs.readFileSync(out, 'utf8')); fs.rmSync(out)
const sym = new Map(T.symbols.map((s) => [s.id, s]))
const h = (s) => createHash('sha256').update(s).digest('hex')
const by = (rows, k, v) => { const m = new Map(); for (const x of rows) { if (!m.has(x[k])) m.set(x[k], new Set()); m.get(x[k]).add(x[v]) } return m }
const ok = (set) => set.size >= 3 && set.size <= 12
const cands = { callers: [], importers: [], implementations: [], type_users: [] }

for (const [id, files] of by(T.calls.map((c) => ({ to: c.callee, file: c.file })), 'to', 'file')) {
  const s = sym.get(id); if (!s || s.kind !== 'function' || s.qname.includes('.')) continue
  const f = new Set([...files].filter((x) => x !== s.file)); if (f.size < 2 || f.size > 12) continue
  cands.callers.push({ id: `callers:${s.file}:${s.qname}`, kind: 'callers', truth: [...f].sort(),
    prompt: `Which files other than ${s.file} contain a call to the function \`${s.qname}\` exported from ${s.file}?` })
}
for (const [file, from] of by(T.imports, 'to', 'from')) {
  if (!file.startsWith('src/') || !ok(from)) continue
  cands.importers.push({ id: `importers:${file}`, kind: 'importers', truth: [...from].sort(),
    prompt: `Which files directly import ${file}? Count every import statement of that module, including type-only imports and re-exports.` })
}
for (const [id, from] of by(T.heritage.filter((x) => x.kind === 'implements').map((x) => ({ to: x.to, file: sym.get(x.from)?.file })), 'to', 'file')) {
  const s = sym.get(id); if (!s || !ok(from)) continue
  cands.implementations.push({ id: `implementations:${s.file}:${s.qname}`, kind: 'implementations', truth: [...from].sort(),
    prompt: `In which files is a class declared that directly implements the interface \`${s.qname}\` defined in ${s.file}?` })
}
for (const [id, files] of by(T.refs.map((x) => ({ to: x.to, file: x.file })), 'to', 'file')) {
  const s = sym.get(id); if (!s || !['class', 'interface', 'type'].includes(s.kind) || !s.exported) continue
  const f = new Set([...files].filter((x) => x !== s.file)); if (!ok(f)) continue
  cands.type_users.push({ id: `type_users:${s.file}:${s.qname}`, kind: 'type_users', truth: [...f].sort(),
    prompt: `Which files other than ${s.file} refer to the ${s.kind} \`${s.qname}\` defined in ${s.file}, by any use of its name (imports included)?` })
}
const N = { callers: 9, importers: 12, implementations: 3, type_users: 8 }
const tasks = Object.entries(N).flatMap(([k, n]) => cands[k].sort((a, b) => (h(a.id) < h(b.id) ? -1 : 1)).slice(0, n))
console.error(JSON.stringify(Object.fromEntries(Object.entries(cands).map(([k, v]) => [k, v.length]))), 'tasks', tasks.length)
const prov = /^Commit: (\S+)/m.exec(fs.readFileSync(path.join(fix, 'PROVENANCE'), 'utf8'))?.[1]
fs.writeFileSync(path.join(import.meta.dirname, 'tasks.json'), JSON.stringify({ fixture: `typeorm @ ${prov} (src/)`, truth: `TypeScript checker ${T.ts_version}`, tasks }, null, 1) + '\n')
