import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { AnalyzeImpactData, FindTestsData, GetRelationshipsData, ImpactCompletenessData, TracePathsData } from '../core/generated.js'
import { cmp } from '../meshstore/order.js'

export type DiagramTool = 'trace_paths' | 'get_relationships' | 'analyze_impact' | 'find_tests' | 'impact_completeness'
export type DiagramFormat = 'mermaid' | 'dot' | 'mermaid-sequence'
type Basis = 'observed' | 'inferred' | 'unresolved' | 'runtime'
export type DiagramHop = { type: string; basis: Basis }
export type DiagramNode = { key: string; name: string; path: string; line?: number }
type Edge = { from: string; to: string; type: string; basis: Basis; assertion?: string }
type Point = { key?: string; id?: string; name: string; path: string; line?: number; start_line?: number }
type Options = { tool: DiagramTool; format: DiagramFormat; direction: string; maxNodes: number; snapshot: string; commit: string | null; truncated: boolean }
type Graph = { nodes: Map<string, DiagramNode>; edges: Edge[]; paths: Edge[][]; notes: string[] }

// A key's digest gives each diagram language a compact legal identifier even for arbitrary filenames.
const digest = (key: string) => 'n' + createHash('sha256').update(key).digest('hex').slice(0, 10)
const point = (p: Point, scope = ''): DiagramNode => ({
  key: JSON.stringify([scope, p.key ?? p.id ?? [p.path, p.line, p.name]]),
  name: p.name, path: p.path, line: p.start_line ?? p.line,
})

export function projectAnswer(tool: DiagramTool, data: unknown, subjects: string[], lookup: (id: string) => DiagramNode, impactEdges: Map<string, DiagramHop & { to: string }>, completenessHops = new Map<string, DiagramHop>()): Graph {
  const g: Graph = { nodes: new Map(), edges: [], paths: [], notes: [] }
  const add = (n: DiagramNode) => { if (!g.nodes.has(n.key)) g.nodes.set(n.key, n); return n.key }
  const connect = (from: string, to: string, type: string, basis: Basis, assertion?: string): Edge => {
    const e = { from, to, type: basis === 'runtime' ? type + ' (runtime)' : type, basis, assertion }
    g.edges.push(e)
    return e
  }
  const boundary = (from: string, b: { assertion_id: string; reason: string; path: string; line: number; type: string }) =>
    connect(from, add({ key: 'boundary:' + b.assertion_id, name: b.reason, path: b.path, line: b.line }), b.type, 'unresolved', b.assertion_id)
  const subjectKeys = (tool === 'trace_paths' ? [] : subjects).map(s => add(lookup(s)))
  // A reach row can refer to a set without specifying which member was reached.
  const targetSet = () => subjectKeys.length === 1 ? subjectKeys[0]! : add({ key: 'subject-set', name: 'Any of the queried subjects', path: '' })
  if (tool === 'trace_paths') {
    const r = data as TracePathsData
    const node = (k: string) => {
      const n = r.nodes[k]
      return add(n ? point({ ...n, id: k }, n.repository?.id) : lookup(k))
    }
    if (!r.paths.length) subjects.forEach(node)
    for (const p of r.paths) {
      p.nodes.forEach(node)
      g.paths.push(p.assertions.map((a, i) => {
        const hop = r.relationships[a]!
        return connect(node(p.nodes[i]!), node(p.nodes[i + 1]!), hop.type, 'runtime' in hop ? 'runtime' : hop.basis, a)
      }))
    }
    for (const b of r.boundaries) boundary(node(b.from_id), b)
    g.notes.push(r.conclusion)
  } else if (tool === 'get_relationships') {
    const r = data as GetRelationshipsData
    const subject = subjectKeys[0]!
    const seen = new Set<string>()
    for (const row of r.relationships) {
      if (!row.other.id) {
        boundary(subject, { ...row, reason: row.reason ?? row.resolution, path: row.site.path, line: row.site.start_line })
        seen.add(row.assertion_id)
        continue
      }
      const far = add(point({ ...row.other, name: row.other.name ?? row.other.id, path: row.other.path ?? row.other.module ?? '' }, row.repository?.id))
      connect(row.direction === 'in' ? far : subject, row.direction === 'in' ? subject : far, row.type, row.basis ?? 'unresolved')
    }
    for (const c of r.observed_calls ?? []) {
      const other = c.direction === 'in' ? c.from : c.to
      const far = add(point({ ...other, key: other.stable_key }, other.repository_id))
      connect(c.direction === 'in' ? far : subject, c.direction === 'in' ? subject : far, c.stale ? 'stale call' : 'calls', 'runtime')
    }
    for (const b of r.boundaries) if (!seen.has(b.assertion_id)) boundary(add(lookup(b.from_id)), b)
  } else if (tool === 'analyze_impact') {
    const r = data as AnalyzeImpactData
    for (const row of r.dependents) {
      const from = add(point(row, row.repository?.id))
      const edge = !row.repository && impactEdges.get(row.id)
      if (edge) connect(from, add(lookup(edge.to)), edge.type, edge.basis)
      else connect(from, targetSet(), `impact at depth ${row.depth} (${row.relationship})`, row.basis ?? 'runtime')
    }
  } else if (tool === 'find_tests') {
    for (const row of (data as FindTestsData).tests) {
      const from = add(point(row, row.repository?.id))
      if (row.basis === 'inferred' && row.chain.length > 1) {
        connect(from, add(point(row.chain.at(-1)!, row.repository?.id)), row.evidence, row.basis ?? 'runtime')
        continue
      }
      const chain = row.chain.map(p => add(point(p, row.repository?.id)))
      if (chain.length > 1) {
        for (let i = 1; i < chain.length; i++) connect(chain[i - 1]!, chain[i]!, 'test reach', row.basis ?? 'runtime')
      } else connect(from, targetSet(), row.evidence, row.basis ?? 'runtime')
    }
  } else {
    const r = data as ImpactCompletenessData
    g.notes.push(`base ${r.base.snapshot_id}, head ${r.head.snapshot_id}`)
    for (const change of r.changed) {
      const scope = (change.change === 'deleted' ? r.base.snapshot_id : r.head.snapshot_id) ?? ''
      const changed = add(point(change, scope))
      if (change.test) connect(add(point(change.test, scope)), changed, change.test.evidence, change.test.basis)
      for (const row of change.dependents) {
        const dependent = add(point(row, scope))
        let from = dependent
        for (let i = 0; i < row.chain.length - 1; i++) {
          const assertion = row.chain[i]!.assertion_id!
          const hop = completenessHops.get(scope + ':' + assertion)!
          const to = i + 2 === row.chain.length ? changed : add(point(row.chain[i + 1]!, scope))
          connect(from, to, hop.type, 'runtime' in hop ? 'runtime' : hop.basis, assertion)
          from = to
        }
        if (row.test) connect(add(point(row.test, scope)), dependent, row.test.evidence, row.test.basis)
      }
    }
  }
  if (g.edges.some(e => e.basis === 'runtime')) g.notes.push('An absent call may still occur outside the observed window.')
  return g
}

// Process directory subtrees deepest first. Every original node retains its owner for edge remapping.
function groupNodes(g: Graph, max: number) {
  const visible = new Map(g.nodes)
  const owner = new Map([...visible.keys()].map(k => [k, k]))
  const members = new Map<string, string[]>()
  if (visible.size > max) {
    for (const n of visible.values()) {
      let dir = posix.dirname(n.path || '.')
      while (true) {
        const keys = members.get(dir) ?? []
        keys.push(n.key)
        members.set(dir, keys)
        if (dir === '.' || posix.dirname(dir) === dir) break
        dir = posix.dirname(dir)
      }
    }
    members.set('.', [...g.nodes.keys()])
  }
  const groups = new Map<string, number>()
  const depth = (p: string) => p === '.' ? 0 : p.split('/').length
  for (const dir of [...members.keys()].sort((a, b) => depth(b) - depth(a) || cmp(a, b))) {
    if (visible.size <= max) break
    const originals = members.get(dir)!
    const merged = new Set(originals.map(k => owner.get(k)!))
    if (merged.size < 2) continue
    const key = 'directory:' + dir
    for (const k of merged) { visible.delete(k); groups.delete(k) }
    for (const k of originals) owner.set(k, key)
    visible.set(key, { key, path: dir, name: `${dir} (${originals.length} nodes)` })
    groups.set(key, originals.length)
  }
  return { visible, owner, groups }
}

// Mermaid decodes numeric entities in labels. Escape structural punctuation, control characters and HTML.
const mermaid = (s: string) => [...s].map(c => /[\p{L}\p{N} ._/-]/u.test(c) ? c : `#${c.codePointAt(0)};`).join('')
const quoted = (s: string) => JSON.stringify(s)
const label = (n: DiagramNode) => n.name + (n.path && !n.key.startsWith('directory:') ? ` · ${n.path}${n.line ? ':' + n.line : ''}` : '')
const legend = 'solid = observed, dashed = inferred, dotted or crossed = unresolved'
export function renderDiagram(g: Graph, o: Options): string {
  const dot = o.format === 'dot', sequence = o.format === 'mermaid-sequence'
  const comment = dot ? '// ' : '%% '
  const lines = [comment + `snapshot ${o.snapshot} commit ${o.commit ?? 'unknown'} tool ${o.tool}`, comment + legend]
  const { visible, owner, groups } = groupNodes(g, o.maxNodes)
  for (const key of groups.keys()) lines.push(comment + 'collapsed ' + mermaid(visible.get(key)!.name))
  for (const note of g.notes) lines.push(comment + note)
  if (o.truncated) lines.push(comment + 'The source query returned a bounded or partial answer.')
  lines.push(dot ? 'digraph G {' : sequence ? 'sequenceDiagram' : 'flowchart ' + o.direction)
  if (dot) lines.push('  rankdir=' + (o.direction === 'TD' ? 'TB' : o.direction))
  const grouped = groups.size > 0 && !sequence
  const nodes = [...visible.values()].sort((a, b) => cmp(a.key, b.key))
  const ids = new Map<string, string>(), used = new Set<string>()
  for (const n of nodes) {
    let alias = digest(n.key)
    while (used.has(alias)) alias += '_'
    ids.set(n.key, alias)
    used.add(alias)
  }
  const directories = new Map<string, DiagramNode[]>()
  for (const n of nodes) {
    const dir = grouped ? posix.dirname(n.path || '.') : '.'
    const list = directories.get(dir) ?? []
    list.push(n)
    directories.set(dir, list)
  }
  let cluster = 0
  for (const [dir, list] of directories) {
    cluster++
    if (grouped) lines.push(dot ? `  subgraph cluster_${cluster} { label=${quoted(dir)};` : `  subgraph g${cluster}["${mermaid(dir)}"]`)
    for (const n of list) {
      const k = ids.get(n.key)!, text = label(n)
      lines.push(dot ? `  ${k} [label=${quoted(text)}];` : sequence ? `  participant ${k} as ${mermaid(text)}` : `  ${k}["${mermaid(text)}"]`)
    }
    if (grouped) lines.push(dot ? '  }' : '  end')
  }
  const seen = new Set<string>()
  let edgeIndex = 0
  const emit = (e: Edge) => {
    const from = owner.get(e.from)!, to = owner.get(e.to)!
    if (from === to && e.from !== e.to) return
    const key = JSON.stringify([from, to, e.type, e.basis, groups.size ? null : e.assertion])
    if (!sequence && seen.has(key) && (groups.size || e.assertion)) return
    seen.add(key)
    const a = ids.get(from)!, b = ids.get(to)!
    if (dot) lines.push(`  ${a} -> ${b} [label=${quoted(e.type)}, style=${{ observed: 'solid', inferred: 'dashed', unresolved: 'dotted', runtime: 'bold' }[e.basis]}];`)
    else if (sequence) lines.push(`  ${a}${{ observed: '->>', inferred: '-->>', unresolved: '--x', runtime: '->>' }[e.basis]}${b}: ${mermaid(e.type)}`)
    else {
      lines.push(`  ${a} ${e.basis === 'observed' ? '-->' : '-.->'}|"${mermaid(e.type)}"| ${b}`)
      if (e.basis !== 'observed') lines.push(`  linkStyle ${edgeIndex} stroke-dasharray:${e.basis === 'inferred' ? '6 4' : '1 3'}`)
    }
    edgeIndex++
  }
  if (sequence) {
    for (const [i, hops] of g.paths.entries()) {
      if (g.paths.length > 1) lines.push(`  %% Path ${i + 1}`)
      hops.forEach(emit)
    }
    g.edges.filter(e => e.basis === 'unresolved').forEach(emit)
  } else g.edges.forEach(emit)
  if (dot) lines.push('}')
  return lines.join('\n') + '\n'
}

export { point as diagramPoint }
