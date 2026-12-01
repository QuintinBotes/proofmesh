// Line-range history (FR2003, `git log -L` semantics): each snapshot symbol's line interval is projected backwards through the zero-context
// first-parent hunks of the commits that change its file, renames followed, so a commit counts for a symbol only when it changes a line
// inside it; anything changed above an interval only shifts its coordinates. Patch bodies are never kept.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { historyGit, type History } from './history.js'

type Hunk = { from: number; removed: number; next: number; added: number }
type Patch = { before?: string; after?: string; hunks: Hunk[] }
export type LineSymbol = { id: string; path: string; start_line: number; end_line: number; content_hash: string }
export type Churn = { commits: number; lines_added: number | null; lines_deleted: number | null; last_changed: string; renamed_from?: string }
/** One commit's effect on one symbol, as symbol history reads it: `path` and [lo, hi) (zero-based) are where the symbol stood after the commit. */
export type Step = { id: string; sha: string; time: number; path: string; lo: number; hi: number; added: number; deleted: number; moved_from?: string; created: boolean }
/** A half-open, zero-based line interval [lo, hi). */
type Range = { id: string; lo: number; hi: number }
type Available = Extract<History, { available: true }>
// Body lines start with <, > or ~, so none can be read as a header; the prefixes and hunk spacing are fixed whatever the user's config.
const patchOptions = ['-U0', '--inter-hunk-context=0', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--output-indicator-new=>', '--output-indicator-old=<', '--output-indicator-context=~']
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
/** A hunk's new side as a zero-based start: a hunk adding nothing names the line before the gap. */
function parseHunk(line: string): Hunk | undefined {
  const m = HUNK.exec(line)
  if (!m) return
  const removed = Number(m[2] ?? 1), added = Number(m[4] ?? 1)
  return { from: Number(m[1]), removed, next: Number(m[3]) - Number(added > 0), added }
}

/** A path from a patch header, unquoted from git's C-style quoting; undefined for /dev/null. */
function gitPath(value: string, prefixed: boolean): string | undefined {
  let s = value.replace(/\t$/, '')
  if (s.startsWith('"')) {
    const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' }
    s = s.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, e: string) => e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : escapes[e] ?? e)
  }
  return s === '/dev/null' ? undefined : prefixed ? s.slice(2) : s
}

function patches(text: string): Patch[] {
  const result: Patch[] = []
  let p: Patch | undefined
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { p = { hunks: [] }; result.push(p); continue }
    if (!p) continue
    if (line.startsWith('--- ')) p.before = gitPath(line.slice(4), true)
    else if (line.startsWith('+++ ')) p.after = gitPath(line.slice(4), true)
    else if (line.startsWith('rename from ')) p.before = gitPath(line.slice(12), false)
    else if (line.startsWith('rename to ')) p.after = gitPath(line.slice(10), false)
    else if (line.startsWith('@@ ')) { const h = parseHunk(line); if (h) p.hunks.push(h) }
  }
  return result
}

/** Moves r from a commit's new side to its old side and returns the lines of r the commit added and deleted. */
function project(r: Range, hunks: Hunk[]) {
  let added = 0, deleted = 0, before = 0, within = 0
  for (const h of hunks) {
    const end = h.next + h.added
    if (end <= r.lo) { before += h.removed - h.added; continue }
    if (h.next >= r.hi) break
    const hit = Math.max(0, Math.min(r.hi, end) - Math.max(r.lo, h.next))
    // A boundary inside a replaced block keeps its relative line, clipped to the old block.
    const offset = Math.min(h.removed, Math.max(0, r.lo - h.next))
    const oldHit = (r.hi >= end ? h.removed : Math.min(h.removed, r.hi - h.next)) - offset
    before += offset - Math.max(0, r.lo - h.next)
    within += oldHit - hit
    added += hit; deleted += oldHit
  }
  r.lo += before; r.hi += before + within
  return { added, deleted }
}

/**
 * Per symbol id, the commits of a first-parent history that change a line inside it, with the lines they added and deleted there and the
 * newest one's date; a commit touching more than maxFiles files moves the intervals but is not counted. read gives a file's snapshot content.
 */
export function lineChurn(root: string, history: Available, symbols: LineSymbol[], maxFiles: number, read: (hash: string) => Buffer | undefined, sink?: (step: Step) => void): Map<string, Churn> {
  const counts = new Map<string, Churn>(), ranges = new Map<string, Range[]>(), hashes = new Map<string, string>()
  for (const s of symbols) {
    const list = ranges.get(s.path) ?? []
    list.push({ id: s.id, lo: s.start_line - 1, hi: s.end_line })
    ranges.set(s.path, list)
    hashes.set(s.path, s.content_hash)
  }
  if (!ranges.size || !history.commits.length) return counts
  const git = (args: string[], input?: string) => {
    const r = historyGit(root, args, input)
    if (r.status !== 0) throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', `git ${args[0]} failed in ${root}: ${r.error?.message ?? r.stderr.trim()}`)
    return r.stdout
  }
  const tree = new Map(git(['ls-tree', '-rz', history.commit]).split('\0').filter(Boolean).map((row) => {
    const tab = row.indexOf('\t')
    return [row.slice(tab + 1), row.slice(0, tab).split(' ')[2]!]
  }))
  // Lines never committed belong to no commit: the snapshot's content is aligned to the blob at its commit before history is walked.
  for (const [file, hash] of hashes) {
    const blob = tree.get(file)
    if (!blob) { ranges.delete(file); continue }
    const source = read(hash)
    if (!source) throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', `the snapshot's content of ${file} is unavailable`)
    if (createHash(blob.length === 40 ? 'sha1' : 'sha256').update(`blob ${source.length}\0`).update(source).digest('hex') === blob) continue
    const committed = historyGit(root, ['cat-file', 'blob', blob], undefined, 'buffer')
    if (committed.status !== 0) throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', `git cat-file failed in ${root}: ${committed.stderr.toString().trim()}`)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-churn-'))
    try {
      const old = path.join(dir, 'old'), next = path.join(dir, 'next')
      fs.writeFileSync(old, committed.stdout); fs.writeFileSync(next, source)
      const diff = historyGit(root, ['diff', '--no-index', ...patchOptions, '--', old, next])
      if (diff.status !== 0 && diff.status !== 1) throw new ProofmeshError('DEPENDENCY_UNAVAILABLE', `git diff could not align ${file} with its committed content: ${diff.stderr.trim()}`)
      const hunks = diff.stdout.split('\n').flatMap((line) => parseHunk(line) ?? [])
      for (const r of ranges.get(file)!) project(r, hunks)
      ranges.set(file, ranges.get(file)!.filter((r) => r.lo < r.hi))
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }
  // The lines of a file's blob, undefined when git has no such blob (a root commit has no parent).
  const blobLines = (spec: string) => { const r = historyGit(root, ['cat-file', 'blob', spec]); return r.status === 0 ? r.stdout.split('\n') : undefined }
  const significant = (lines: string[]) => lines.flatMap((l, i) => l.trim() ? [{ t: l.trim(), i }] : [])
  /** Where a body that a commit added whole stood in another file it removed it from (FR2041): its lines equal, whitespace aside. */
  const moveSource = (sha: string, p: Patch, r: Range, others: Patch[]): { path: string; lo: number; hi: number } | undefined => {
    const body = significant(blobLines(`${sha}:${p.after}`)?.slice(r.lo, r.hi) ?? [])
    if (!body.length) return
    for (const q of others) {
      if (q === p || !q.before || !q.hunks.some((h) => h.removed >= body.length)) continue
      const old = blobLines(`${sha}^:${q.before}`)
      if (!old) continue
      for (const h of q.hunks) {
        const cand = significant(old.slice(h.from - 1, h.from - 1 + h.removed))
        for (let k = 0; k + body.length <= cand.length; k++) {
          if (body.every((b, j) => b.t === cand[k + j]!.t)) return { path: q.before, lo: h.from - 1 + cand[k]!.i, hi: h.from + cand[k + body.length - 1]!.i }
        }
      }
    }
  }
  // Only the commits that change one of the files can move or touch its lines; their first-parent patches are read a bounded group at a time.
  // shortcut: with a sink every commit is read, since a move can lead into any file; upgrade by filtering on the removed paths if a long history is slow.
  // A patch of a text file may hold a NUL past git's binary check, so commits are told apart by a token no patch can hold (#488).
  const mark = `\x01${randomUUID()}\x01`
  const wanted = new Set(ranges.keys()), relevant = history.commits.filter((c) => sink || c.files.some((f) => wanted.has(f.path)))
  for (let i = 0; i < relevant.length && ranges.size; i += 256) {
    const commits = relevant.slice(i, i + 256)
    const log = git(['log', '--no-walk=unsorted', '--stdin', '--diff-merges=first-parent', `--format=${mark}%H${mark}`, '-M', ...patchOptions, '-p'], `${commits.map((c) => c.sha).join('\n')}\n`).split(mark)
    for (const [j, c] of commits.entries()) {
      if (log[j * 2 + 1] !== c.sha) throw new ProofmeshError('INTERNAL_ERROR', `git log answered other commits than the window's in ${root}`)
      // All intervals move at once, so a rename and a path reused in one commit cannot take each other's intervals.
      const all = patches(log[j * 2 + 2] ?? '')
      const moves: Array<[string, Range]> = []
      const selected = all.filter((p) => p.after && ranges.has(p.after)).map((p) => ({ p, list: ranges.get(p.after!)! }))
      for (const { p } of selected) ranges.delete(p.after!)
      for (const { p, list } of selected) {
        for (const r of list) {
          const span = { lo: r.lo, hi: r.hi }
          const { added, deleted } = project(r, p.hunks)
          if (c.files.length > maxFiles || !(added || deleted)) continue
          if (sink) {
            // A body added whole is created here, or moved in from the file that lost an equal one in the same commit.
            const whole = r.lo >= r.hi && !deleted, from = whole ? moveSource(c.sha, p, span as Range, all) : undefined
            sink({ id: r.id, sha: c.sha, time: c.time, path: p.after!, ...span, added, deleted, ...(from ? { moved_from: from.path } : {}), created: whole && !from })
            if (from) moves.push([from.path, { id: r.id, lo: from.lo, hi: from.hi }])
          }
          const n = counts.get(r.id) ?? { commits: 0, lines_added: 0, lines_deleted: 0, last_changed: new Date(c.time * 1000).toISOString() }
          n.commits++; n.lines_added! += added; n.lines_deleted! += deleted
          counts.set(r.id, n)
        }
        const live = list.filter((r) => r.lo < r.hi)
        if (p.before && live.length) ranges.set(p.before, [...(ranges.get(p.before) ?? []), ...live])
      }
      for (const [file, r] of moves) ranges.set(file, [...(ranges.get(file) ?? []), r])
    }
  }
  return counts
}
