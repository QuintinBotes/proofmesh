// Writes bench/agent/tasks.json: 30 tasks on the pinned fixture (bench/agent/fixture.sh: TypeORM src/ and test/ @ 3d55188c), each
// with an automated check whose truth comes from the TypeScript checker (bench/graph-bench/truth.mjs), never from a tool under test.
//   node bench/agent/gen-tasks.mjs <fixture-dir>
// Kinds: callers_2hop and dependents (multi-step impact), test_selection, implementations, type_users (answers are file sets),
// and completeness (an edit: add a parameter and update every caller; checked by the compiler, see run.mjs).
// Selection is deterministic: candidates ordered by a hash of their id, first N per kind.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeTruth } from '../graph-bench/lib.mjs'

const fix = path.resolve(process.argv[2] ?? '')
const out = path.join(os.tmpdir(), `agent-truth-${process.pid}.json`)
const r = spawnSync('node', [path.join(import.meta.dirname, '..', 'graph-bench', 'truth.mjs'), fix, out], { encoding: 'utf8', maxBuffer: 1 << 28 })
if (r.status !== 0) throw new Error(r.stderr)
const T = JSON.parse(fs.readFileSync(out, 'utf8')); fs.rmSync(out)
const truth = makeTruth(T)
const sym = new Map(T.symbols.map((s) => [s.id, s]))
const h = (s) => createHash('sha256').update(s).digest('hex')
const by = (rows, k, v) => { const m = new Map(); for (const x of rows) { if (!m.has(x[k])) m.set(x[k], new Set()); m.get(x[k]).add(x[v]) } return m }
const within = (set, lo, hi) => set.size >= lo && set.size <= hi
const fileOf = (key) => key.split('::')[0]
const cands = { completeness: [], callers_2hop: [], dependents: [], test_selection: [], implementations: [], type_users: [] }
const topFn = (s) => s && s.kind === 'function' && !s.qname.includes('.') && s.file.startsWith('src/')

// Direct callers per function, outside its own file; exported functions with 2..8 caller files are edit tasks.
for (const [id, files] of by(T.calls.map((c) => ({ to: c.callee, file: c.file })), 'to', 'file')) {
  const s = sym.get(id); if (!topFn(s)) continue
  const f = new Set([...files].filter((x) => x !== s.file))
  if (s.exported && within(f, 2, 8)) cands.completeness.push({ id: `completeness:${s.file}:${s.qname}`, kind: 'completeness', edit: true, file: s.file, fn: s.qname, caller_files: [...f].sort(),
    prompt: `In ${s.file}, add a new required last parameter \`strictMode: boolean\` to the function \`${s.qname}\`, and update every call of it anywhere in the repository (src/ and test/) to pass \`false\`. Edit the files in place. Then reply "done" and a JSON array of the files you edited.` })
}
// Callers two levels up: files holding a function that reaches the target through at most two calls.
for (const s of T.symbols) {
  if (!topFn(s)) continue
  const t = truth.truthFor({ kind: 'transitive_callers', target: { file: s.file, qname: s.qname }, depth: 2 })
  // The truth also names base members reached by dispatch (an interface or abstract method); they hold no call, so they are not "a function that calls".
  const callers = new Set(T.calls.map((c) => truth.tKey(c.caller)))
  const files = new Set([...t.items].filter((k) => callers.has(k)).map(fileOf).filter((x) => x !== s.file)); const direct = new Set(T.calls.filter((c) => c.callee === s.id).map((c) => c.file))
  if (within(files, 4, 15) && [...files].some((x) => !direct.has(x))) cands.callers_2hop.push({ id: `callers_2hop:${s.file}:${s.qname}`, kind: 'callers_2hop', truth: [...files].sort(),
    prompt: `Which files other than ${s.file} contain a function that calls \`${s.qname}\` (from ${s.file}) directly, or calls a function that calls it? Follow calls two levels up and include both the direct and the indirect callers' files.` })
}
// Transitive importers of a src module, counting src/ files only.
const impIn = by(T.imports, 'to', 'from')
for (const [file] of impIn) {
  if (!file.startsWith('src/')) continue
  const direct = impIn.get(file) ?? new Set(), seen = new Set(direct), q = [...direct]
  for (const d of direct) for (const x of impIn.get(d) ?? []) seen.add(x)
  seen.delete(file); const f = new Set([...seen].filter((x) => x.startsWith('src/')))
  if (within(f, 6, 30) && [...f].some((x) => !direct.has(x))) cands.dependents.push({ id: `dependents:${file}`, kind: 'dependents', truth: [...f].sort(),
    prompt: `If ${file} changed its exports, which files under src/ could be affected: those that import it directly, and those that import such a file (two levels of imports, re-exports included)? List every such src/ file.` })
}
for (const [file, from] of impIn) {
  if (!file.startsWith('src/')) continue
  const tests = new Set([...from].filter((x) => x.startsWith('test/')))
  if (within(tests, 3, 12)) cands.test_selection.push({ id: `test_selection:${file}`, kind: 'test_selection', truth: [...tests].sort(),
    prompt: `${file} is about to change. Which files under test/ import it directly (test files and the helper files they use alike), so that they must be re-checked or run? List them.` })
}
for (const [id, from] of by(T.heritage.filter((x) => x.kind === 'implements').map((x) => ({ to: x.to, file: sym.get(x.from)?.file })), 'to', 'file')) {
  const s = sym.get(id); if (!s || !s.file.startsWith('src/') || !within(from, 3, 12)) continue
  cands.implementations.push({ id: `implementations:${s.file}:${s.qname}`, kind: 'implementations', truth: [...from].sort(),
    prompt: `In which files is a class declared that directly implements the interface \`${s.qname}\` defined in ${s.file}?` })
}
for (const [id, files] of by(T.refs.map((x) => ({ to: x.to, file: x.file })), 'to', 'file')) {
  const s = sym.get(id); if (!s || !s.file.startsWith('src/') || !['class', 'interface', 'type'].includes(s.kind) || !s.exported) continue
  const f = new Set([...files].filter((x) => x !== s.file && x.startsWith('src/'))); if (!within(f, 3, 12)) continue
  cands.type_users.push({ id: `type_users:${s.file}:${s.qname}`, kind: 'type_users', truth: [...f].sort(),
    prompt: `Which files under src/ other than ${s.file} refer to the ${s.kind} \`${s.qname}\` defined in ${s.file}, by any use of its name (imports included)?` })
}
const N = { completeness: 5, callers_2hop: 7, dependents: 7, test_selection: 5, implementations: 3, type_users: 3 }
const tasks = Object.entries(N).flatMap(([k, n]) => cands[k].sort((a, b) => (h(a.id) < h(b.id) ? -1 : 1)).slice(0, n))
console.error(JSON.stringify(Object.fromEntries(Object.entries(cands).map(([k, v]) => [k, v.length]))), 'tasks', tasks.length)
const prov = /^Commit: (\S+)/m.exec(fs.readFileSync(path.join(fix, 'PROVENANCE'), 'utf8'))?.[1]
fs.writeFileSync(path.join(import.meta.dirname, 'tasks.json'), JSON.stringify({ fixture: `typeorm @ ${prov} (src/, test/)`, truth: `TypeScript checker ${T.ts_version}`, tasks }, null, 1) + '\n')
