// Symbol history (FR2040 to FR2045): the commits that changed a symbol or a file, newest first, from the snapshot's commit backwards along the
// first-parent line. A symbol is traced with line-range history through the shared reader (indexer/line-history.ts), a move followed; a file
// by the files its commits changed, renames followed. Author, body and diff are read for the page's commits only, and only when asked.
import { MAX_COMMITS, historyGit, readHistory, type History } from '../indexer/history.js'
import { lineChurn, type Step } from '../indexer/line-history.js'

type Available = Extract<History, { available: true }>
export type Include = 'author' | 'body' | 'diff'
export type HistoryRow = {
  hash: string; date: string; subject: string; path: string; lines_added: number | null; lines_deleted: number | null
  change?: 'added' | 'moved'; moved_from?: string; generated?: true; author?: string; body?: string; diff?: string
}
export type Subject = { id?: string; start_line?: number; end_line?: number; content_hash?: string | null; path: string }
const BODY_BYTES = 2048, DIFF_BYTES = 4096
type Raw = HistoryRow & { sha: string; lo?: number; hi?: number; moved?: boolean }

/** The snapshot's commit backwards, first-parent, as far as the reader goes. */
export const subjectHistory = (root: string, commit: string | null | undefined) => readHistory(root, commit, { commits: MAX_COMMITS }, true)

/** A symbol's rows: each commit whose diff changes a line inside it, a body added whole being `added` or, with an equal body removed from another file in the same commit, `moved`. */
function symbolRows(root: string, history: Available, s: Required<Subject>, read: (hash: string) => Buffer | undefined): Raw[] {
  const steps: Step[] = []
  lineChurn(root, history, [{ id: s.id, path: s.path, start_line: s.start_line, end_line: s.end_line, content_hash: s.content_hash! }], Infinity, read, (x) => steps.push(x))
  return steps.map((x): Raw => ({
    sha: x.sha, hash: x.sha.slice(0, 8), date: new Date(x.time * 1000).toISOString().slice(0, 10), subject: '', path: x.path, lo: x.lo, hi: x.hi, moved: x.moved_from !== undefined,
    // A body that only moved is unchanged: it added and deleted nothing.
    lines_added: x.moved_from ? 0 : x.added, lines_deleted: x.moved_from ? 0 : x.deleted, ...(x.created ? { change: 'added' as const } : x.moved_from ? { change: 'moved' as const, moved_from: x.moved_from } : {}),
  }))
}

/** A file's rows: each commit that changed it, under the path it had then; a commit that renamed it is `moved`. */
function fileRows(history: Available, file: string): Raw[] {
  const rows: Raw[] = []
  let at = file
  for (const c of history.commits) {
    const f = c.files.find((x) => x.path === file)
    if (!f) continue
    rows.push({ sha: c.sha, hash: c.sha.slice(0, 8), date: new Date(c.time * 1000).toISOString().slice(0, 10), subject: '', path: at, lines_added: f.added, lines_deleted: f.deleted, ...(f.renamed_from !== undefined ? { change: 'moved' as const, moved_from: f.renamed_from } : {}) })
    if (f.renamed_from !== undefined) at = f.renamed_from
  }
  return rows
}

/** The hunks of a patch whose new side overlaps [lo, hi): a symbol's share of the commit's diff. */
function hunksIn(patch: string, lo: number, hi: number): string {
  const out: string[] = []
  let keep = false
  for (const line of patch.split('\n')) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (m) {
      const n = Number(m[2] ?? 1), at = Number(m[1]) - Number(n > 0)
      keep = n > 0 ? at < hi && at + n > lo : at > lo && at < hi
    }
    if (keep) out.push(line)
  }
  return out.join('\n')
}

const cut = (text: string, bytes: number) => Buffer.byteLength(text) <= bytes ? text : `${Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/�$/, '')}\n[cut at ${bytes} bytes]`

/**
 * The rows of a symbol or, without an id, of a file, newest first; the page's rows get their subject and what include asks for.
 * Commit messages are data: a subject is text and is never read as anything else.
 */
export function historyRows(root: string, history: Available, subject: Subject, include: Include[], page: { offset: number; size: number }, read: (hash: string) => Buffer | undefined): { rows: HistoryRow[]; total: number } {
  const all = subject.id ? symbolRows(root, history, subject as Required<Subject>, read) : fileRows(history, subject.path)
  const rows = all.slice(page.offset, page.offset + page.size)
  if (rows.length) {
    const log = historyGit(root, ['log', '--no-walk=unsorted', '--stdin', '--format=%x01%H%x00%an%x00%s%x00%b'], `${rows.map((r) => r.sha).join('\n')}\n`)
    const info = new Map(log.stdout.split('\x01').slice(1).map((e) => { const [sha, author, s, ...body] = e.split('\0'); return [sha!, { author: author!, subject: s!, body: body.join('\0').trim() }] as const }))
    for (const r of rows) {
      const i = info.get(r.sha)
      r.subject = i?.subject ?? ''
      if (include.includes('author') && i) r.author = i.author
      if (include.includes('body') && i?.body) r.body = cut(i.body, BODY_BYTES)
      if (include.includes('diff') && !r.moved) {
        const patch = historyGit(root, ['show', '--diff-merges=first-parent', '--format=', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-M', r.sha, '--', r.path])
        const text = r.lo === undefined ? patch.stdout : hunksIn(patch.stdout, r.lo, r.hi!)
        if (text.trim()) r.diff = cut(text.trimEnd(), DIFF_BYTES)
      }
    }
  }
  return { rows: rows.map(({ sha: _s, lo: _l, hi: _h, moved: _m, ...row }) => row), total: all.length }
}

/** The limitations every history answer carries: what was read, and why history may be missing or short. */
export function historyNotes(history: History, symbol: boolean, total: number): string[] {
  if (!history.available) return [`no_history: ${history.reason}, so no commit is known.`]
  const n = history.commits.length
  return [
    ...(history.shallow ? [`history_shallow: the repository is a shallow clone, so history runs out at ${history.commits.at(-1)?.sha.slice(0, 12) ?? 'its first commit'}, the oldest commit read; older commits that changed the subject are not listed.`] : []),
    `Read from ${n} commit${n === 1 ? '' : 's'} along the first-parent line back from ${history.commit.slice(0, 12)}: a merge is one commit, by its diff against its first parent. ${symbol
      ? 'A commit is listed when its diff changes a line inside the symbol, traced back from its range in the snapshot (git log -L semantics); a body added whole is added, or moved when a body equal to it, whitespace aside, was removed from another file in the same commit. Edits the snapshot holds that were never committed are not listed.'
      : 'A commit is listed when it changes the file, renames followed.'} Subjects are returned as written and never interpreted; authors, bodies and diffs only when asked. ${total} commit${total === 1 ? '' : 's'} found.`,
    ...(history.capped ? [`The history holds more commits than the ${n} read; the oldest are left out.`] : []),
  ]
}
