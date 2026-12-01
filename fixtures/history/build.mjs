// fixtures/history: a git repository built from a fixed, scripted commit sequence, so history counts are known (#239, #238).
// Usage: node fixtures/history/build.mjs <empty directory>. Identity and dates are fixed, so the same script always gives the same commits.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const M = 'src/model.ts', S = 'db/schema.sql', T = 'src/types.ts', X = 'test/model.test.ts', U = 'src/util.ts', C = 'src/client.ts', L = 'src/legacy.ts', R = 'src/serializer.ts'
const P = 'src/pricing.ts', F = 'src/format.ts', G = 'src/config.ts'
/** The pages a bulk commit adds with a licence header on pricing.ts: 101 files, over hotspots' max_files_per_commit of 100. */
export const DOCS = Array.from({ length: 100 }, (_, i) => `docs/page-${String(i + 1).padStart(3, '0')}.md`)
const HEADER = '// SPDX-License-Identifier: Apache-2.0\n'
/** pricing.ts by revision: 2 grows price, which only shifts discount; 3 changes discount; 4 adds the header above both; 5 changes price. */
const PRICE = (body) => `export function price(n: number): number {\n${body}}\n`, DISCOUNT = (by) => `export function discount(n: number): number {\n  return n - ${by}\n}\n`
const PRICING = [
  PRICE('  return n * 2\n') + DISCOUNT(1),
  PRICE('  const base = n * 2\n  return base + base / 10\n') + DISCOUNT(1),
  PRICE('  const base = n * 2\n  return base + base / 10\n') + DISCOUNT(2),
  HEADER + PRICE('  const base = n * 2\n  return base + base / 10\n') + DISCOUNT(2),
  HEADER + PRICE('  const base = n * 2\n  return base + base / 5\n') + DISCOUNT(2),
]

/** Each file's text at revision n: a one-line edit per revision. model.ts imports types.ts and the test imports model.ts; nothing links schema.sql, client.ts or serializer.ts. */
const TEXT = {
  [M]: (n) => `import type { Kind } from './types'\nexport const modelRevision = ${n}\nexport function model(kind: Kind): Kind {\n  return kind\n}\n`,
  [S]: (n) => `-- revision ${n}\ncreate table model (id integer primary key, kind text not null);\n`,
  [T]: (n) => `export type Kind = 'a' | 'b'\nexport const typesRevision = ${n}\n`,
  [X]: (n) => `import { model } from '../src/model'\nexport const testRevision = ${n}\nexport function modelKeepsKind(): boolean {\n  return model('a') === 'a'\n}\n`,
  [U]: (n) => `export const utilRevision = ${n}\n`,
  [C]: (n) => `export const clientRevision = ${n}\nexport function send(body: string): string {\n  return body\n}\n`,
  [L]: (n) => `export const serializerRevision = ${n}\nexport function serialize(value: unknown): string {\n  return JSON.stringify(value)\n}\n`,
  [P]: (n) => PRICING[n - 1],
  [F]: () => `export function format(n: number): string {\n  return String(n)\n}\n`,
  [G]: (n) => `export const configRevision = ${n}\n`,
}
for (const d of DOCS) TEXT[d] = () => `# ${d}\n`
TEXT[R] = TEXT[L]

/**
 * The commits, oldest first: the files each changes, and a rename of legacy.ts to serializer.ts with no other change (commit 19). From
 * commit 22: pricing.ts, a bulk commit (25), a branch merged with --no-ff (26 on feature, 28 the merge), and a merge with -s ours that
 * changes nothing (29 on side, 30). Commits 26 and 29 are not on the first-parent line.
 */
export const COMMITS = [
  { files: ['README.md', 'tsconfig.json', M, S, T] },
  { files: [M, S, T] },
  { files: [M, S, X] },
  { files: [M, S, U] },
  { files: [M, S, U] },
  { files: [M, S] },
  { files: [M, S] },
  { files: [M, S] },
  { files: [M, T, X] },
  { files: [M, T, X] },
  { files: [S] },
  { files: [S] },
  { files: [T] },
  { files: [T] },
  { files: [X] },
  { files: [X] },
  { files: [C, L] },
  { files: [C, L] },
  { rename: [L, R] },
  { files: [C, R] },
  { files: [C, R] },
  { files: [P] },
  { files: [P] },
  { files: [P] },
  { files: [P, ...DOCS] },
  { branch: 'feature', files: [F, P] },
  { files: [G] },
  { merge: 'feature' },
  { branch: 'side', files: [G] },
  { merge: 'side', strategy: 'ours' },
]

/**
 * Every pair that changes together at the default thresholds (min_shared 3, min_degree 0.3), counted from COMMITS by hand: degree is
 * shared / min(a's commits, b's commits). src/util.ts shares two commits with model.ts, under min_shared; serializer.ts counts the two
 * commits made as legacy.ts. Linked pairs are joined by an import.
 */
export const PAIRS = [
  { a: M, b: S, shared: 8, a_commits: 10, b_commits: 10, degree: 0.8, linked: false },
  { a: M, b: T, shared: 4, a_commits: 10, b_commits: 6, degree: 0.67, linked: true },
  { a: M, b: X, shared: 3, a_commits: 10, b_commits: 5, degree: 0.6, linked: true },
  { a: C, b: R, shared: 4, a_commits: 4, b_commits: 5, degree: 1, linked: false },
]
/** Every file the repository holds at its last commit, but DOCS. */
export const FILES = ['README.md', 'tsconfig.json', M, S, T, X, U, C, R, P, F, G]

const day = (n) => `2026-01-${String(n).padStart(2, '0')}T12:00:00.000Z`
/**
 * find_hotspots' file rows at the defaults (365 days, max_files_per_commit 100), counted from COMMITS by hand along the first-parent line:
 * merge 28 counts once, for what it brings against its first parent (format.ts, and price in pricing.ts), and 26 not at all; merge 30
 * changes nothing; bulk commit 25 is skipped. serializer.ts counts the two commits made as legacy.ts and the rename. dependents: the
 * other files whose symbols use one of the file's (the test calls model, model.ts uses Kind). Ordered by commits, then path.
 */
export const HOTSPOT_FILES = [
  { path: S, line: 1, commits: 10, lines_added: 11, lines_deleted: 9, last_changed: day(12), dependents: 0 },
  { path: M, line: 1, commits: 10, lines_added: 14, lines_deleted: 9, last_changed: day(10), dependents: 1 },
  { path: T, line: 1, commits: 6, lines_added: 7, lines_deleted: 5, last_changed: day(14), dependents: 1 },
  { path: R, line: 1, commits: 5, lines_added: 7, lines_deleted: 3, last_changed: day(21), dependents: 0, renamed_from: L },
  { path: X, line: 1, commits: 5, lines_added: 9, lines_deleted: 4, last_changed: day(16), dependents: 0 },
  { path: C, line: 1, commits: 4, lines_added: 7, lines_deleted: 3, last_changed: day(21), dependents: 0 },
  { path: P, line: 1, commits: 4, lines_added: 10, lines_deleted: 3, last_changed: day(28), dependents: 0 },
  { path: U, line: 1, commits: 2, lines_added: 2, lines_deleted: 1, last_changed: day(5), dependents: 0 },
  { path: 'README.md', line: 1, commits: 1, lines_added: 1, lines_deleted: 0, last_changed: day(1), dependents: 0 },
  { path: G, line: 1, commits: 1, lines_added: 1, lines_deleted: 0, last_changed: day(27), dependents: 0 },
  { path: F, line: 1, commits: 1, lines_added: 3, lines_deleted: 0, last_changed: day(28), dependents: 0 },
  { path: 'tsconfig.json', line: 1, commits: 1, lines_added: 1, lines_deleted: 0, last_changed: day(1), dependents: 0 },
]
/**
 * Symbol rows with level 'symbol': a commit counts for a symbol when its diff changes a line inside it. Every revision edits only the
 * *Revision line, so the functions count their first commit alone; commit 23 grows price and only shifts discount, which is not counted;
 * the rename (19) changes no line. schema.sql's table and its two columns (#609) only ever had their first commit. Module symbols are the file rows.
 */
export const HOTSPOT_SYMBOLS = [
  { name: 'modelRevision', path: M, commits: 10 },
  { name: 'typesRevision', path: T, commits: 6 },
  { name: 'testRevision', path: X, commits: 5 },
  { name: 'clientRevision', path: C, commits: 4 },
  { name: 'serializerRevision', path: R, commits: 4 },
  { name: 'price', path: P, commits: 3 },
  { name: 'discount', path: P, commits: 2 },
  { name: 'utilRevision', path: U, commits: 2 },
  { name: 'id', path: S, commits: 1 },
  { name: 'kind', path: S, commits: 1 },
  { name: 'model', path: S, commits: 1 },
  { name: 'send', path: C, commits: 1 },
  { name: 'configRevision', path: G, commits: 1 },
  { name: 'format', path: F, commits: 1 },
  { name: 'model', path: M, commits: 1 },
  { name: 'serialize', path: R, commits: 1 },
  { name: 'Kind', path: T, commits: 1 },
  { name: 'modelKeepsKind', path: X, commits: 1 },
]

export function build(dir) {
  const date = (i) => `2026-01-${String(i + 1).padStart(2, '0')}T12:00:00Z`
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' }
  const git = (args, extra = {}) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' })
  fs.mkdirSync(dir, { recursive: true })
  git(['init', '-q'])
  const revision = new Map()
  for (const [i, c] of COMMITS.entries()) {
    const when = { GIT_AUTHOR_DATE: date(i), GIT_COMMITTER_DATE: date(i) }
    if (c.merge) { git(['merge', '-q', '--no-ff', ...(c.strategy ? ['-s', c.strategy] : []), '-m', `commit ${i + 1}`, c.merge], when); continue }
    if (c.branch) git(['checkout', '-q', '-B', c.branch])
    if (c.rename) git(['mv', ...c.rename])
    for (const f of c.files ?? []) {
      const n = (revision.get(f) ?? 0) + 1
      revision.set(f, n)
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
      const text = f === 'README.md' ? '# history fixture\n' : f === 'tsconfig.json' ? '{ "compilerOptions": { "strict": true } }\n' : TEXT[f](n)
      fs.writeFileSync(path.join(dir, f), text)
    }
    git(['add', '-A'])
    git(['commit', '-q', '-m', `commit ${i + 1}`], when)
    if (c.branch) git(['checkout', '-q', 'main'])
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  if (!process.argv[2]) { console.error('usage: node fixtures/history/build.mjs <empty directory>'); process.exit(2) }
  console.log(build(path.resolve(process.argv[2])))
}
