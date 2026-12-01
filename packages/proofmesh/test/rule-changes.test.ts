import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { ImpactCompletenessData } from '../src/core/generated.js'
import { check } from '../src/core/schemas.js'
import { cli, fixtureRepo, tmpDir, tool } from './helpers.js'

type Rule = NonNullable<ImpactCompletenessData['rules']>[number]
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()

/** fixtures/ts-rules committed, then edited by `change` and committed again; both revisions indexed through the CLI. */
function review(change: (repo: string) => void) {
  const repo = tmpDir('pm-rule-changes-'), d = tmpDir()
  fs.cpSync(path.join(fixtureRepo('ts-rules')), repo, { recursive: true })
  git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'base')
  const base = git(repo, 'rev-parse', 'HEAD')
  change(repo)
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'head')
  const head = git(repo, 'rev-parse', 'HEAD')
  expect(cli(['--data-dir', d, 'init']).status).toBe(0)
  expect(cli(['--data-dir', d, 'repo', 'add', repo]).status).toBe(0)
  const done = cli(['--data-dir', d, 'completeness', repo, `${base}..${head}`])
  expect([0, 1], done.stderr).toContain(done.status)
  const repository_id = (tool(d, 'list_repositories').data as { repositories: Array<{ id: string }> }).repositories[0]!.id
  const ask = (input: Record<string, unknown> = {}) => tool(d, 'impact_completeness', { repository_id, base, head, include_rules: true, ...input })
  return { d, repo, base, head, ask }
}
const edit = (repo: string, file: string, ...pairs: Array<[string, string]>) => {
  const p = path.join(repo, file)
  let text = fs.readFileSync(p, 'utf8')
  for (const [from, to] of pairs) { expect(text).toContain(from); text = text.replace(from, to) }
  fs.writeFileSync(p, text)
}
const summary = (r: Rule) => `${r.change} ${r.kind}/${r.enforcement} ${r.path}:${r.line} ${r.text}`

describe('FR5600 FR5601 FR5602 FR5604 impact_completeness include_rules: the rules a change edits or removes (fixtures/ts-rules)', () => {
  let r: ReturnType<typeof review>
  beforeAll(() => {
    r = review((repo) => edit(repo, 'src/orders.ts',
      ['if (quantity <= 0) throw', 'if (quantity < 0) throw'],
      ["  if (order.customer.trim() === '') throw new Error('customer required')\n", ''],
      ['@Min(1)\n  quantity', '@Min(2)\n  quantity'],
      ['export const MAX_ITEMS = 50', 'export const MAX_ITEMS = 60'],
      ["  if (typeof quantity !== 'number')", "  if (order.total > 1000) throw new Error('too large')\n  if (typeof quantity !== 'number')"]))
  }, 300000)

  it('FR5600 an edited enforcing line is edited with where it is in head, a removed one is removed, each inferred with its base path, lines, text and guarded symbol', () => {
    const env = r.ask()
    expect(check('tools/impact_completeness.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const rules = (env.data as unknown as ImpactCompletenessData).rules!
    expect(rules.map(summary)).toEqual([
      'edited validator/decorator src/orders.ts:15 @Min(1)',
      'edited threshold/throw src/orders.ts:30 if (quantity <= 0)',
      "removed guard/throw src/orders.ts:33 if (order.customer.trim() === '')",
    ])
    expect(rules.every((x) => x.basis === 'inferred' && x.language === 'typescript')).toBe(true)
    expect(rules[0]).toMatchObject({ target: 'quantity', symbol: { qualified_name: 'src/orders:OrderDto.quantity' }, head: { path: 'src/orders.ts', line: 15, text: '@Min(2)' } })
    expect(rules[1]).toMatchObject({ symbol: { qualified_name: 'src/orders:place' }, head: { path: 'src/orders.ts', line: 30, text: 'if (quantity < 0)' } })
    expect(rules[2]).toMatchObject({ symbol: { qualified_name: 'src/orders:place' }, head: null })
  })

  it('FR5601 a rule the diff leaves alone, a rule it adds and a constant it changes are not listed', () => {
    const text = JSON.stringify((r.ask().data as unknown as ImpactCompletenessData).rules)
    // MAX_ITEMS changed, but the guard that reads it did not; the new guard is an addition, not an edit.
    expect(text).not.toMatch(/MAX_ITEMS|order\.total > 1000|MIN_TOTAL|factorial/)
  })

  it('FR5600 without include_rules the answer has no rules; with it the lean answer has one rule row each', () => {
    expect((r.ask({ include_rules: false }).data as unknown as ImpactCompletenessData).rules).toBeUndefined()
    const lean = (r.ask({ envelope: 'lean' }) as { text?: string }).text!
    expect(lean.split('\n').filter((l) => /\brule edited\b|\brule removed\b/.test(l)).map((l) => l.replace(/\s+/g, ' ').trim())).toEqual([
      expect.stringMatching(/^OrderDto\.quantity src\/orders\.ts:15 rule edited validator decorator @Min\(1\) inferred$/),
      expect.stringMatching(/^place src\/orders\.ts:30 rule edited threshold throw "if \(quantity <= 0\)" inferred$/),
      expect.stringMatching(/^place src\/orders\.ts:33 rule removed guard throw "if \(order\.customer\.trim\(\) === ''\)" inferred$/),
    ])
    expect(lean).toContain('rules lists the 3 business-rule candidates')
  })

  it('FR5602 a later page does not read the rules again', () => {
    const first = r.ask({ limits: { max_rows: 1 } })
    const cursor = (first.completion as { next_cursor?: string } | undefined)?.next_cursor
    expect((first.data as unknown as ImpactCompletenessData).rules).toHaveLength(1)
    if (cursor) expect((r.ask({ limits: { max_rows: 1 }, cursor }).data as unknown as ImpactCompletenessData).rules).toBeUndefined()
  })
})

describe('FR5600 a rule edited in a renamed file is edited, listed at its base path with its head path', () => {
  it('follows the rename', () => {
    const r = review((repo) => {
      fs.mkdirSync(path.join(repo, 'src/orders'))
      git(repo, 'mv', 'src/orders.ts', 'src/orders/place.ts')
      edit(repo, 'src/orders/place.ts', ['if (quantity <= 0) throw', 'if (quantity < 1) throw'])
    })
    const rules = (r.ask().data as unknown as ImpactCompletenessData).rules!
    expect(rules.map((x) => `${x.change} ${x.path}:${x.line} -> ${x.head ? `${x.head.path}:${x.head.line}` : '-'}`)).toEqual(['edited src/orders.ts:30 -> src/orders/place.ts:30'])
  }, 300000)
})
