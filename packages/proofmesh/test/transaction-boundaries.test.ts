import { describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool } from './helpers.js'
import { check } from '../src/core/schemas.js'

type Finding = {
  rule: string; tool: string; evidence?: string; level: string; path: string; line: number; symbol: { qualified_name: string }
  transaction: { opens: Array<{ api: string; kind: string; line: number; scope: { from_line: number; to_line: number } }>; call?: { kind: string; target: string; path: string; line: number; via: string[] } }
}
const last = (s: string) => s.split(/[:.]/).pop()!
const findings = async (fixture: string) => {
  const { dataDir } = await indexedDataDir(fixtureRepo(fixture))
  const env = tool(dataDir, 'get_findings', {})
  expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
  return (env.data.findings as unknown as Finding[]).filter((f) => f.tool === 'proofmesh transactions')
}
const boundaries = (all: Finding[]) => all.filter((f) => f.rule === 'transaction_boundary').map((f) => `${last(f.symbol.qualified_name)} ${f.transaction.opens.map((o) => `${o.api}@${o.line}`).join(',')}`)
const calls = (all: Finding[]) => all.filter((f) => f.rule === 'external_call_in_transaction').map((f) => `${last(f.symbol.qualified_name)} ${f.transaction.call!.kind} ${f.transaction.call!.target}${f.transaction.call!.via.length ? ` via ${f.transaction.call!.via.map(last).join('>')}` : ''}`)

describe.each([
  ['ts-transactions', 'TypeScript',
    ['place transaction()@11', 'ship startTransaction()@23', 'refund @Transactional@31', 'audit $transaction()@38', 'tidy transaction()@46'],
    ['place http POST api/inventory/reserve', 'place message kafka:orders.placed via announce', 'ship http POST api/shipping/{param}', 'refund http POST api/payments/{param}/refund', 'audit http POST api/audit']],
  ['cs-transactions', 'C#',
    ['PlaceAsync BeginTransaction@36', 'CancelAsync [Transactional]@46', 'SaveAsync SaveChangesAsync@56'],
    ['PlaceAsync http POST api/inventory/{sku}/reserve via Reserve', 'PlaceAsync message kafka:orders.placed via Announce', 'PlaceAsync http GET api/inventory/{sku} via SendReceipt>GetStock', 'CancelAsync http GET api/inventory/{sku} via GetStock']],
  ['py-transactions', 'Python',
    ['place begin()@11', 'ship begin()@19', 'refund @transaction.atomic@25'],
    ['place http POST api/payments/charge via charge', 'ship http POST api/shipping/ship', 'refund http POST api/payments/refund']],
])('FR5400 to FR5406 transaction boundaries (fixtures/%s)', (fixture, _language, opened, external) => {
  it('FR5400 FR5401 every function that opens a transaction is marked, however it opens one, and a bare save is a unit of work', async () => {
    const all = await findings(fixture)
    expect(boundaries(all)).toEqual(opened)
    expect(all.every((f) => f.evidence === 'inferred')).toBe(true)
    const save = all.find((f) => f.transaction.opens.some((o) => o.kind === 'unit_of_work'))
    if (fixture === 'cs-transactions') expect(save!.transaction.opens).toEqual([{ api: 'SaveChangesAsync', kind: 'unit_of_work', line: 56, scope: { from_line: 56, to_line: 56 } }])
  }, 180000)

  it('FR5402 FR5403 FR5404 an HTTP, message or service call inside a transaction is listed, inferred, with the path to it, and one after the transaction is not', async () => {
    const all = await findings(fixture)
    expect(calls(all)).toEqual(external)
    const found = all.filter((f) => f.rule === 'external_call_in_transaction')
    expect(found.every((f) => f.evidence === 'inferred' && f.level === 'warning' && f.line > 0 && f.transaction.call!.line > 0)).toBe(true)
    // The line is where the call in scope starts; a call through a helper keeps the helper's own site.
    const through = found.find((f) => f.transaction.call!.via.length)!
    expect(through.line).not.toBe(through.transaction.call!.line)
    // Nothing is listed for a function that opens no transaction, or for the call made after one commits.
    expect(found.some((f) => ['notify', 'NotifyAsync'].includes(last(f.symbol.qualified_name)))).toBe(false)
    expect(found.some((f) => /receipt|shipped|confirmed/.test(f.transaction.call!.target))).toBe(false)
  }, 180000)
})

describe('FR5405 the scope of a transaction', () => {
  it('FR5405 a callback, a begin to its commit and a decorated function each bound the lines inside the transaction', async () => {
    const byName = new Map((await findings('ts-transactions')).filter((f) => f.rule === 'transaction_boundary').map((f) => [last(f.symbol.qualified_name), f.transaction.opens[0]!.scope]))
    expect(byName.get('place')).toEqual({ from_line: 11, to_line: 15 })
    expect(byName.get('ship')!.from_line).toBe(23)
    expect(byName.get('ship')!.to_line).toBe(25)
    expect(byName.get('refund')).toEqual({ from_line: 31, to_line: 34 })
  }, 180000)
})
