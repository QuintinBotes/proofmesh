import { beforeAll, describe, expect, it } from 'vitest'
import type { FindRulesData } from '../src/core/generated.js'
import { check } from '../src/core/schemas.js'
import { LEAN, PROFILE } from '../src/query/tools.js'
import { expectedFor, fixtureRepo, indexedDataDir, tool } from './helpers.js'
import { mcpClient } from './mcp-client.js'

type Row = FindRulesData['rules'][number]
type Truth = { path: string; line: number; kind: string; symbol: string }
type Expected = { rules: Truth[]; missed: Array<Omit<Truth, 'symbol'>>; false_positives: Array<Omit<Truth, 'symbol'>>; precision: number; recall: number }

const LANGUAGES = [['cs-rules', 'csharp'], ['ts-rules', 'typescript'], ['py-rules', 'python']] as const
const key = (r: { path: string; line: number; kind: string }) => `${r.path}:${r.line}:${r.kind}`
const ask = (d: string, input: Record<string, unknown> = {}) => {
  const env = tool(d, 'find_rules', input)
  expect(check('tools/find_rules.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
  return { data: env.data as unknown as FindRulesData, env }
}
const dirs = new Map<string, string>()

describe('FR5300 FR5301 FR5302 FR5304 FR5305 business-rule candidates, with precision and recall measured per language (fixtures/cs-rules, ts-rules, py-rules)', () => {
  beforeAll(async () => { for (const [name] of LANGUAGES) dirs.set(name, (await indexedDataDir(fixtureRepo(name))).dataDir) }, 300000)

  for (const [name, language] of LANGUAGES) {
    it(`FR5304 ${language}: the rules found are the labelled ones less the declared misses plus the declared false positives, at the declared precision and recall`, () => {
      const E = expectedFor(name) as Expected
      const { data } = ask(dirs.get(name)!)
      const found = new Set(data.rules.map(key))
      const truth = new Set(E.rules.map(key))
      const expected = new Set([...truth].filter((k) => !E.missed.map(key).includes(k)).concat(E.false_positives.map(key)))
      expect([...found].sort()).toEqual([...expected].sort())
      const hits = [...found].filter((k) => truth.has(k)).length
      const precision = Math.round((hits / found.size) * 100) / 100, recall = Math.round((hits / truth.size) * 100) / 100
      expect({ precision, recall }, `${language} precision ${precision} recall ${recall} over ${found.size} found and ${truth.size} labelled`).toEqual({ precision: E.precision, recall: E.recall })
      expect(Math.min(precision, recall)).toBeGreaterThanOrEqual(0.9)
      expect(data.totals.by_language).toEqual({ [language]: found.size })
    })

    it(`FR5300 ${language}: each rule cites its enforcing line and the symbol it guards, and is labelled inferred`, () => {
      const E = expectedFor(name) as Expected
      const { data } = ask(dirs.get(name)!)
      for (const t of E.rules) {
        const row = data.rules.find((r) => key(r) === key(t))
        if (!row) continue
        expect(row.symbol?.qualified_name, key(t)).toBe(t.symbol)
        expect(row).toMatchObject({ basis: 'inferred', language, path: t.path })
        expect(row.end_line).toBeGreaterThanOrEqual(row.line)
      }
    })
  }

  it('FR5301 a guard is an if that throws or returns on a threshold or state; a null or type check, a loop bound and a field with no constraint are left out, and an enum branch is a rule too', () => {
    const rows = (name: string) => ask(dirs.get(name)!).data.rules.map((r) => `${r.kind}/${r.enforcement} ${r.text}`)
    const cs = rows('cs-rules')
    expect(cs).toContain('threshold/throw if (quantity <= 0)')
    expect(cs).toContain('threshold/throw if (order.Items.Count > Limits.MaxItems)')
    expect(cs).toContain('state/throw if (order.Status == OrderStatus.Cancelled)')
    expect(cs).toContain('guard/throw if (string.IsNullOrWhiteSpace(order.Customer))')
    expect(cs).toContain('threshold/return if (order.Total < Limits.MinTotal)')
    expect(cs).toContain('state/branch if (order.Status is OrderStatus.Paid)')
    // A null check, an early return on a loop bound and an attribute that is no constraint state no rule.
    expect(cs.join('\n')).not.toMatch(/== null|queue == null|i >= queue\.Limit|JsonIgnore/)
    const ts = rows('ts-rules').join('\n')
    expect(ts).toContain("guard/throw if (order.customer.trim() === '')")
    expect(ts).not.toMatch(/typeof|!order\)|!queue\)|i >= queue\.limit|IsOptional/)
    const py = rows('py-rules').join('\n')
    expect(py).not.toMatch(/isinstance|is None|i >= queue\.limit/)
    expect(py).toContain('threshold/throw if len(order.items) > MAX_ITEMS:')
  })

  it('FR5302 a declared validator is a rule: DataAnnotations and FluentValidation (C#), class-validator and zod (TypeScript), pydantic (Python), each naming the member it constrains', () => {
    const v = (name: string) => ask(dirs.get(name)!, { kinds: ['validator'] }).data.rules.map((r) => `${r.enforcement} ${r.target} ${r.text}`)
    expect(v('cs-rules')).toEqual(['attribute Customer Required', 'attribute Quantity Range(1, 100)', 'attribute Note StringLength(20)', 'fluent Customer RuleFor(x => x.Customer).NotEmpty().MaximumLength(80)', 'fluent Quantity RuleFor(x => x.Quantity).InclusiveBetween(1, 100)'])
    expect(v('ts-rules')).toEqual(['decorator email @IsEmail()', 'decorator nickname @Length(3, 20)', 'decorator quantity @Min(1)', 'schema customer z.string().min(1).max(80)', 'schema quantity z.number().int().min(1)'])
    expect(v('py-rules')).toEqual(['schema customer Field(min_length=1, max_length=80)', 'schema quantity conint(ge=1, le=100)', 'decorator customer @field_validator("customer")', 'decorator note @field_validator("note", mode="before")'])
  })
})

describe('FR5303 find_rules lists rules by symbol, file, area, kind and language, with totals and limits, in the extra profile', () => {
  let d: string
  beforeAll(() => { d = dirs.get('ts-rules')! })
  const names = (rs: Row[]) => rs.map((r) => `${r.line}:${r.kind}`)

  it('totals count every rule by kind, language and area, whatever the page holds, and paging with max_rows continues with a cursor', () => {
    const all = ask(d).data
    expect(all.totals).toMatchObject({ rules: 12, files_scanned: 1, by_kind: { validator: 5, guard: 1, threshold: 4, state: 2 }, by_language: { typescript: 12 }, by_area: [{ name: 'src', count: 12 }] })
    const page = tool(d, 'find_rules', { limits: { max_rows: 5 } })
    expect((page.data as unknown as FindRulesData).rules).toHaveLength(5)
    expect((page.data as unknown as FindRulesData).totals.rules).toBe(12)
    expect(page.completion).toMatchObject({ total: 12, truncated: true })
    expect(page.completion.stop_reasons).toContain('max_rows')
    const next = tool(d, 'find_rules', { limits: { max_rows: 5 }, cursor: page.completion.next_cursor })
    expect(names((next.data as unknown as FindRulesData).rules)).toEqual(names(all.rules.slice(5, 10)))
  })

  it('by symbol: a function lists its guards, a class the validators of its members, and a { name, path } names the symbol', () => {
    expect(names(ask(d, { subject_id: { name: 'place', path: 'src/orders.ts' } }).data.rules)).toEqual(['30:threshold', '31:threshold', '32:state', '33:guard', '35:threshold', '38:state'])
    expect(ask(d, { subject_id: { name: 'OrderDto', path: 'src/orders.ts' } }).data.rules.map((r) => r.target)).toEqual(['email', 'nickname', 'quantity'])
    expect(() => tool(d, 'find_rules', { subject_id: 'sym_nonexistent', path: 'src' })).toThrow(/subject_id or path/)
  })

  it('by file, area, kind and language, each narrowing the others; a test file is left out unless asked', () => {
    expect(ask(d, { path: 'src/orders.ts', kinds: ['state'] }).data.rules.map((r) => r.line)).toEqual([32, 38])
    expect(ask(d, { path: 'src' }).data.totals.rules).toBe(12)
    expect(ask(d, { path: 'src/nothing' }).data.totals).toMatchObject({ rules: 0, files_scanned: 0 })
    expect(ask(d, { area: 'src' }).data.totals.rules).toBe(12)
    expect(ask(d, { area: 'lib' }).data.totals.rules).toBe(0)
    expect(ask(d, { language: 'python' }).data.totals.rules).toBe(0)
    const withTests = ask(d, { include_tests: true })
    expect(withTests.data.totals).toMatchObject({ rules: 13, files_scanned: 2 })
    expect(withTests.data.rules.find((r) => r.path === 'src/orders.test.ts')).toMatchObject({ kind: 'threshold', enforcement: 'throw', symbol: { name: 'assertWithinLimit' } })
    expect(ask(d).env.limitations.join('\n')).toMatch(/Test code was left out/)
  })

  it('says what it is: inferred candidates from the captured content, never verified', () => {
    const text = ask(d).env.limitations.join('\n')
    expect(text).toMatch(/not the working tree, and only C#, TypeScript, JavaScript and Python files/)
    expect(text).toMatch(/inferred from the shape of the code .* a candidate for a person to confirm/)
  })

  it('answers lean over MCP as one row per rule ending inferred, and is listed in the extra profile only, never core', async () => {
    expect([PROFILE.find_rules, LEAN.has('find_rules')]).toEqual(['extra', true])
    const listed = (tool(d, 'list_queries', {}).data.tools as Array<{ name: string; profile: string; capability: string }>).find((t) => t.name === 'find_rules')
    expect(listed).toMatchObject({ profile: 'extra', capability: 'read' })
    const lean = (tool(d, 'find_rules', { envelope: 'lean', kinds: ['guard'] }) as { text?: string }).text!.split('\n').filter((l) => !l.startsWith('#'))
    expect(lean).toEqual(['place src/orders.ts:33 guard throw "if (order.customer.trim() === \'\')" inferred'])
    const core = await mcpClient(d)
    try { expect((await core.listTools()).tools.map((t) => t.name)).not.toContain('find_rules') } finally { await core.close() }
    const extra = await mcpClient(d, '--tools', 'extra')
    try {
      expect((await extra.listTools()).tools.map((t) => t.name)).toContain('find_rules')
      const r = await extra.callTool({ name: 'find_rules', arguments: { kinds: ['guard'], envelope: 'full' } })
      expect(r.isError).toBeFalsy()
      expect((r.structuredContent as { data: FindRulesData }).data.totals.rules).toBe(1)
    } finally { await extra.close() }
  })
})
