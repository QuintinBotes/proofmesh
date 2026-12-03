// A credential committed in source never leaves through an answer (#887): FR9400 to FR9408. Every key below is fake and assembled at
// run time, so no token shape sits in this file for the release leak scan to find.
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { analysisVersions } from '../src/indexer/coordinator.js'
import { redactSecrets, secretSpans } from '../src/indexer/secrets.js'
import { cli, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

const j = (...parts: string[]) => parts.join('')
const AWS = j('AK', 'IA', 'Z7QX3M9TB2KD4WRP')
const GCP = j('AI', 'za', 'SyD3k9QmX7vB2nR8tYw4Lp0Zsq1W2e3R4t5Y6'.slice(0, 35))
const AZURE = j('Account', 'Key=', 'k3Jd9QmX7vB2nR8tYw4Lp0Zsq1W2e3R4t5Y6u7I8o9P0aSdFgHjKl1Zx2Cv3Bn4Mq5Wr6Et7Yu8Io9Pa0Sd1Fg2Hj3K'.slice(0, 86), '==')
const GITHUB = j('gh', 'p_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7')
const GITLAB = j('gl', 'pat-', 'Xq2Lm9Rt4V', 'b7Nc1Kz8Hw')
const SLACK = j('xo', 'xb-', '2048193746-5839201746-k3Jd9QmX7vB2nR8tYw4Lp0Zs')
const JWT = j('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')
const GENERIC = j('Qm9x7Tz2', 'Lp4Rk8Wv')
const PEM_BODY = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7k3Jd9QmX7vB2nR8t', 'Yw4Lp0Zsq1W2e3R4t5Y6u7I8o9P0aSdFgHjKl1Zx2Cv3Bn4Mq5Wr6Et7Yu8Io9Pa0Sd1']
const BEGIN = j('-----BEGIN ', 'PRIVATE KEY-----'), END = j('-----END ', 'PRIVATE KEY-----')
const PEM = [BEGIN, ...PEM_BODY, END].join('\n')
const PLANTED = [AWS, GCP, AZURE.slice('AccountKey='.length), GITHUB, GITLAB, SLACK, JWT, GENERIC, ...PEM_BODY]

const CONFIG = [
  `/** Calls the API; for example with the header Authorization: Bearer ${JWT} */`,
  `export const AWS_KEY = "${AWS}"`,
  `export const MAPS = '${GCP}'`,
  `export const STORAGE = "DefaultEndpointsProtocol=https;${AZURE};EndpointSuffix=core.windows.net"`,
  `export const GH = "${GITHUB}"`,
  `export const LAB = "${GITLAB}"`,
  `export const slack = { bot: '${SLACK}' }`,
  `export const dbPassword = "${GENERIC}"`,
  `export const SIGNING = \`${PEM}\``,
  '// Placeholders, URLs, names and words are not credentials.',
  'export const apiToken = process.env.API_TOKEN',
  'export const dbPasswordFromEnv = "${PASSWORD_FROM_THE_ENVIRONMENT}"',
  'export const tokenEndpoint = "https://auth.example/oauth2/v2.0/token"',
  'export const csrfTokenHeader = "X-CSRF-Token-Header-Name"',
  'export const apiKeyName = "service-api-key-v2"',
  'export const secretHint = "xxxxxxxxxxxxxxxx1234"',
  'export function connect(): string { return AWS_KEY + GH }',
  '',
].join('\n')
const README = `# Service\n\nPost with the bot token ${SLACK} to the channel.\n`

let d: string, repo: string, out: string, indexOutput: string
beforeAll(() => {
  repo = fs.realpathSync(tmpDir('pm-secrets-'))
  fs.mkdirSync(path.join(repo, 'src'))
  fs.writeFileSync(path.join(repo, 'src', 'config.ts'), CONFIG)
  fs.writeFileSync(path.join(repo, 'README.md'), README)
  d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  indexOutput = r.stdout + r.stderr
  out = path.join(tmpDir('pm-secrets-bundle-'), 'b.pmb')
}, 240000)

const symbol = (name: string) => withSnapshot(d, (db) => db.prepare("select s.id, s.signature, s.start_line, s.evidence_id from symbol s join file f on f.id = s.file_id where s.name = ? and f.path = 'src/config.ts'").get(name) as { id: string; signature: string | null; start_line: number; evidence_id: string })

describe('FR9400: each pinned rule finds its token shape and redacts it byte for byte', () => {
  it('every rule redacts its planted value, keeps the length and the line breaks, and counts spans by rule without the value', () => {
    const r = redactSecrets(Buffer.from(CONFIG))
    const text = r.bytes.toString('utf8')
    expect(r.bytes.length).toBe(Buffer.byteLength(CONFIG))
    expect(text.split('\n').length).toBe(CONFIG.split('\n').length)
    for (const v of PLANTED) expect(text.includes(v), v.slice(0, 6)).toBe(false)
    expect(r.rules).toEqual({ aws: 1, gcp: 1, azure: 1, github: 1, gitlab: 1, slack: 1, jwt: 1, secret: 1, 'private-key': 2 })
    expect(text).toContain('export const AWS_KEY = "[redacted:aws]******"')
    expect(text).toContain('AccountKey=[redacted:azure]')
    expect(text).toContain(`${BEGIN}\n[redacted:private-key]`)
    expect(JSON.stringify(r.rules)).not.toMatch(/[A-Z0-9]{12}/)
  })

  it('a key written with \\n escapes in one string keeps its escapes', () => {
    const line = `const pem = "${PEM.replaceAll('\n', '\\n')}"`
    const text = redactSecrets(Buffer.from(line)).bytes.toString('utf8')
    expect(text).toBe(`const pem = "${[BEGIN, ...PEM_BODY.map((b) => '[redacted:private-key]'.padEnd(b.length, '*')), END].join('\\n')}"`)
  })
})

describe('FR9401: no false positives on the fixtures and on placeholders', () => {
  it('no file under fixtures/ has a credential-shaped span', () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]))
    const hits = files(path.join(ROOT, 'fixtures')).flatMap((f) => secretSpans(fs.readFileSync(f).toString('latin1')).map((s) => `${path.relative(ROOT, f)} ${s.rule}`))
    expect(hits).toEqual([])
  })

  it('a value from the environment, a template, a URL, a header name, a name with a version and a run of x are kept', () => {
    const negatives = CONFIG.split('\n').slice(CONFIG.split('\n').indexOf('// Placeholders, URLs, names and words are not credentials.'))
    expect(negatives.flatMap((l) => secretSpans(l))).toEqual([])
    expect(secretSpans(j('const word = "', 'AK', 'IA', 'Z7QX3M9TB2KD4WRPQ', '"'))).toEqual([])
  })

  it('a random hex value assigned to a credential name is one, whatever character it starts with', () => {
    expect(secretSpans(j('signing', 'Secret: ', "'", '3f9a8b7c6d5e4f3a2b1c0d9e', "'")).map((s) => s.rule)).toEqual(['secret'])
  })
})

describe('FR9402 FR9403 FR9405: no answer carries a credential, and one that carries redacted text says so', () => {
  it('read_evidence returns the redacted text at the working tree\'s byte range and line, with a limitation naming the rules', () => {
    const s = symbol('AWS_KEY')
    expect(s.start_line).toBe(CONFIG.split('\n').findIndex((l) => l.startsWith('export const AWS_KEY')) + 1)
    const r = tool(d, 'read_evidence', { evidence_ids: [s.evidence_id] })
    const e = (r.data.evidence as Array<{ text: string; start_byte: number; end_byte: number }>)[0]!
    expect(e.text).toContain('[redacted:aws]')
    expect(e.end_byte - e.start_byte).toBe(Buffer.byteLength(e.text))
    expect(r.limitations.some((l) => l.includes('[redacted:<rule>]') && l.includes('aws'))).toBe(true)
    expect(symbol('connect').start_line).toBe(CONFIG.split('\n').findIndex((l) => l.startsWith('export function connect')) + 1)
  })

  it('signatures, doc comments, search_sources, search_concepts, find_symbols and get_symbol_card hold no planted value', () => {
    const answers = JSON.stringify([
      ...['AWS_KEY', 'GH', 'MAPS', 'dbPassword', 'SIGNING', 'slack', 'STORAGE', 'LAB'].map((n) => tool(d, 'get_symbol', { symbol_id: symbol(n).id })),
      tool(d, 'get_symbol_card', { symbol_id: symbol('connect').id }),
      tool(d, 'find_symbols', { text: 'AWS_KEY' }),
      tool(d, 'search_sources', { text: 'export const' }),
      tool(d, 'search_sources', { text: 'Bearer' }),
      tool(d, 'search_concepts', { text: 'bot token channel' }),
    ])
    for (const v of PLANTED) expect(answers.includes(v), v.slice(0, 6)).toBe(false)
    expect(answers).toContain('[redacted:')
    expect(symbol('AWS_KEY').signature ?? '').not.toContain(AWS)
  })

  it('no planted value is anywhere in the data directory, the index output, or a bundle with source', () => {
    const b = cli(['--data-dir', d, 'bundle', 'export', repo, '--out', out, '--include-source', '--query', JSON.stringify({ tool: 'read_evidence', input: { evidence_ids: [symbol('AWS_KEY').evidence_id, symbol('SIGNING').evidence_id] } })])
    expect(b.status, b.stderr).toBe(0)
    expect(b.stdout).toMatch(/2 of them had credential-shaped spans redacted/)
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]))
    const texts = [...files(d), ...files(out)].map((f) => fs.readFileSync(f).toString('latin1'))
    expect(texts.length).toBeGreaterThan(10)
    for (const v of PLANTED) {
      expect(texts.some((t) => t.includes(v)), v.slice(0, 6)).toBe(false)
      expect(indexOutput.includes(v), v.slice(0, 6)).toBe(false)
    }
  })
})

describe('FR9404: status counts the files with a redacted span, by rule', () => {
  it('workspace_status and proofmesh status name the files and rules, and no value', () => {
    const r = tool(d, 'workspace_status')
    expect(r.data.redacted_secrets).toEqual({ files: 2, by_rule: { aws: 1, azure: 1, gcp: 1, github: 1, gitlab: 1, jwt: 1, 'private-key': 1, secret: 1, slack: 2 } })
    const s = cli(['--data-dir', d, 'status'])
    expect(s.status, s.stderr).toBe(0)
    expect(s.stdout).toContain('redacted credentials in 2 files: aws 1, azure 1, gcp 1, github 1, gitlab 1, jwt 1, private-key 1, secret 1, slack 2')
  })
})

describe('FR9406 FR9407: the snapshot matches the working tree as it redacts it, and its identity names the rules', () => {
  it('status --fresh is current after the index; a rotated key leaves the redacted copy, and so the snapshot, as it was, and another edit does not', () => {
    const fresh = () => JSON.parse(cli(['--data-dir', d, 'status', '--fresh', repo, '--json']).stdout) as { current: boolean; changed: Array<{ path: string }> }
    expect(fresh().current).toBe(true)
    try {
      fs.writeFileSync(path.join(repo, 'src', 'config.ts'), CONFIG.replace(AWS, AWS.slice(0, -1) + 'Q'))
      expect(fresh().current).toBe(true)
      fs.writeFileSync(path.join(repo, 'src', 'config.ts'), CONFIG.replace('AWS_KEY =', 'AWS_KEYS ='))
      expect(fresh()).toMatchObject({ current: false, changed: [{ path: 'src/config.ts' }] })
    } finally {
      fs.writeFileSync(path.join(repo, 'src', 'config.ts'), CONFIG)
    }
  })

  it('the secrets rules version is part of snapshot identity', () => {
    expect(analysisVersions().secrets).toBe('1')
    const identity = withSnapshot(d, (db) => JSON.parse((db.prepare("select value from meta where key = 'identity'").get() as { value: string }).value) as Record<string, unknown>)
    expect(identity.secrets).toBe('1')
  })
})
