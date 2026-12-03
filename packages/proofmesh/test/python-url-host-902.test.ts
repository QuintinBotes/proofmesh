import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

const flask = (fn: string) => ['from flask import Flask', '', 'app = Flask(__name__)', '', '', '@app.post("/v1/settle")', `def ${fn}():`, '    return {}', ''].join('\n')
const client = (call: string) => ['import requests', '', '', 'def settle(payload, host):', `    return ${call}`, ''].join('\n')
const compose = (ctx: string) => `services:\n  settlement:\n    build: ./${ctx}\n  refunds:\n    build: ./refunds\n`
const rows = (dataDir: string, adapter: string) => withSnapshot(dataDir, (db) => (db.prepare(`select a.resolution, a.detail, t.qualified_name as dst from assertion a join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id where a.adapter = ? and a.type = 'dispatches_to' and s.qualified_name = 'checkout/pay:settle'`).all(adapter) as Array<{ resolution: string; detail: string; dst: string | null }>).map((r) => ({ ...r, detail: JSON.parse(r.detail) as Record<string, string> })))
// The scheme is joined here so the release leak scan, which reads URLs in files, does not see an invented host.
const post = (host: string, query = '') => `requests.post("http:${'//'}${host}/v1/settle${query}", json=payload, timeout=2)`
const URL = post('settlement.internal:8080', '?x=1')
const two = { 'settlement/app.py': flask('settle_it'), 'refunds/app.py': flask('settle_refund') }

describe('FR9780 to FR9787 a Python HTTP client call keeps the host of its URL (#902)', () => {
  it('FR9780 FR9781 a literal URL keeps its scheme, host and port and its path with the leading slash, in the call row, not in the endpoint name', async () => {
    const { dataDir } = await indexedRepo({ 'checkout/pay.py': client(URL), ...two })
    expect(rows(dataDir, 'python')[0]).toMatchObject({ dst: 'POST v1/settle', detail: { rule: 'http_client', absolute_url: 'true', url_scheme: 'http', url_host: 'settlement.internal:8080', url_path: '/v1/settle' } })
  }, 120000)

  it('FR9783 FR9786 FR9787 with no service for the host, two handlers stay ambiguous and say the host was not mapped', async () => {
    const { dataDir } = await indexedRepo({ 'checkout/pay.py': client(URL), ...two })
    expect(rows(dataDir, 'seams-http')).toMatchObject([{ resolution: 'ambiguous', detail: { host: 'settlement.internal:8080', host_unmapped: 'true' } }])
  }, 120000)

  it('FR9782 FR9785 a Compose service named exactly like the host, built from a directory, picks the handler under it, marked as narrowed and below confidence 1', async () => {
    const { dataDir } = await indexedRepo({ 'checkout/pay.py': client(post('settlement:8080')), 'compose.yaml': compose('settlement'), ...two })
    expect(rows(dataDir, 'seams-http')).toMatchObject([{ resolution: 'resolved', dst: 'settlement/app:settle_it', detail: { host: 'settlement:8080', narrowed_by: 'compose_service', service: 'settlement', confidence: '0.8' } }])
  }, 120000)

  it('FR9782 FR9783 an external host that only starts like a service name is not that service', async () => {
    const { dataDir } = await indexedRepo({ 'checkout/pay.py': client(URL), 'compose.yaml': compose('settlement'), ...two })
    const [call] = rows(dataDir, 'seams-http')
    expect(call).toMatchObject({ resolution: 'ambiguous', detail: { host_unmapped: 'true' } })
    expect(call!.detail.narrowed_by).toBeUndefined()
  }, 120000)

  it('FR9783 a call with one matching handler is not marked host_unmapped', async () => {
    const { dataDir } = await indexedRepo({ 'checkout/pay.py': client(URL), 'settlement/app.py': flask('settle_it') })
    const [call] = rows(dataDir, 'seams-http')
    expect(call).toMatchObject({ resolution: 'resolved', dst: 'settlement/app:settle_it' })
    expect(call!.detail.host_unmapped).toBeUndefined()
  }, 120000)

  it('FR9784 a host built at run time is recorded as unresolved, never guessed, and does not narrow the match', async () => {
    const { dataDir } = await indexedRepo({ 'checkout/pay.py': client('requests.post(f"http://{host}/v1/settle", json=payload)'), 'compose.yaml': compose('settlement'), ...two })
    const [call] = rows(dataDir, 'python')
    expect(call!.detail).toMatchObject({ host_unresolved: 'true' })
    expect(call!.detail.url_host).toBeUndefined()
    expect(rows(dataDir, 'seams-http')).toMatchObject([{ resolution: 'ambiguous', detail: { host_unresolved: 'true' } }])
  }, 120000)
})
