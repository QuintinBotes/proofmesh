import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { classify, loadPiiRules } from '../src/query/pii.js'
import { cli, expectedFor, fixtureRepo, indexedDataDir, ROOT, tmpDir, tool } from './helpers.js'

type Col = { column: string; tags: string[]; basis: string; property?: { qualified_name: string }; column_symbol?: { id: string } }
type Reader = { endpoint: { qualified_name: string }; column: string; access: string; via: string[]; evidence: string }
type Reach = { tables: Array<{ qualified_name: string; pii?: { columns: Col[]; endpoints: Reader[]; horizon: boolean }; schema?: { columns: Array<{ name: string; pii?: { tags: string[]; basis: string } }> } }> }
type Finding = { rule: string; level: string; message: string; symbol: { qualified_name: string } | null; pii?: { table: string; endpoint: string; columns: Array<{ column: string; basis: string; via: string[]; evidence: string }> } }

const reach = (dataDir: string, table: string) => {
  const env = tool(dataDir, 'get_table_reach', { table })
  expect(check('tools/get_table_reach.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
  return { data: env.data as unknown as Reach, limitations: env.limitations.join('\n') }
}
const findings = (dataDir: string) => {
  const env = tool(dataDir, 'get_findings', {})
  expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
  return (env.data as unknown as { findings: Finding[] }).findings.filter((f) => f.rule === 'pii_exposure')
}
const readers = (rs: Reader[], access = 'read') => rs.filter((r) => r.access === access).map((r) => ({ endpoint: r.endpoint.qualified_name, column: r.column }))
const bare = (cols: Col[]) => cols.map(({ column, tags, basis }) => ({ column, tags, basis }))

describe('FR4500 FR4501 FR4502 FR4503 FR4505 FR4506 PII column tags and the endpoints that read them (fixtures/cs-pii)', () => {
  const E = expectedFor('cs-pii')
  let dataDir: string, repoId: string
  beforeAll(async () => { ({ dataDir, repoId } = await indexedDataDir(fixtureRepo('cs-pii'))) }, 180000)

  it('FR4501 FR4502 a declared annotation (EF PersonalData, ProtectedPersonalData, and an attribute pii.yaml names) tags a member as declared, a column name as inferred; FR4503 get_table_reach lists the endpoints that read them', () => {
    const t = reach(dataDir, E.table)
    const pii = t.data.tables[0]!.pii!
    expect(bare(pii.columns)).toEqual(E.columns)
    expect(pii.columns.every((c) => c.property)).toBe(true)
    // Resolved static reads: Id and Notes are not personal, so the exists endpoint and the product endpoint appear nowhere.
    expect(readers(pii.endpoints)).toEqual(E.static_readers.map((r: { endpoint: string; column: string }) => r))
    expect(pii.endpoints.every((r) => r.via.join() === 'static_read' && ['resolved', 'inferred'].includes(r.evidence))).toBe(true)
    expect(t.limitations).toMatch(/never from its values/)
    expect(reach(dataDir, 'Products').data.tables[0]!.pii).toBeUndefined()
  })

  it('FR4504 an imported run that saw an endpoint read a tagged property counts as observed', () => {
    const r = cli(['--data-dir', dataDir, 'observe', 'import', repoId, path.join(ROOT, 'fixtures', 'cs-pii', 'property-reads.json')])
    expect(r.status, r.stderr).toBe(0)
    const pii = reach(dataDir, E.table).data.tables[0]!.pii!
    expect(pii.endpoints.filter((x) => x.evidence === 'observed').map((x) => ({ endpoint: x.endpoint.qualified_name, column: x.column, via: x.via }))).toEqual(E.observed_readers.map((x: { endpoint: string; column: string }) => ({ ...x, via: ['observed_read'] })))
  })

  it('FR4505 get_symbol carries the tag on an entity member, and none on a member that is not personal', () => {
    const sym = (name: string) => {
      const id = (tool(dataDir, 'find_symbols', { text: name, kinds: ['property'] }).data.symbols as Array<{ id: string; qualified_name: string }>).find((s) => s.qualified_name === `Shop.Data.${name}`)!.id
      const env = tool(dataDir, 'get_symbol', { symbol_id: id })
      expect(check('tools/get_symbol.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
      return (env.data.symbol as { pii?: { tags: string[]; basis: string; sources: string[] } }).pii
    }
    expect(sym('Customer.Email')).toEqual({ tags: ['email'], basis: 'inferred', sources: ['name:email'] })
    expect(sym('Customer.TaxReference')).toMatchObject({ basis: 'declared', sources: ['annotation:ProtectedPersonalData'] })
    expect(sym('Customer.Nickname')).toMatchObject({ basis: 'declared', sources: ['annotation:Sensitive'] })
    expect(sym('Customer.Notes')).toBeUndefined()
  })

  it('FR4506 get_findings lists one pii_exposure finding per endpoint reading tagged columns: a warning when a declared tag is read, a note when only names tag it', () => {
    const f = findings(dataDir)
    expect(f.map((x) => `${x.symbol?.qualified_name} ${x.level} ${x.pii!.columns.map((c) => `${c.column}:${c.basis}`).join(',')}`)).toEqual([
      'GET api/customers/{id}/contact note Email:inferred',
      'GET api/customers/{id}/name warning FullName:declared',
      'GET api/customers/{id}/notes warning Nickname:declared',
      'GET api/customers/{id}/exists note PhoneNumber:inferred',
    ])
    expect(f.find((x) => x.pii!.endpoint.endsWith('exists'))!.pii!.columns[0]).toMatchObject({ via: ['observed_read'], evidence: 'observed' })
  })
})

describe('FR4500 FR4502 FR4507 PII rules: defaults, .proofmesh/pii.yaml and name matching', () => {
  const rules = (yaml?: string) => {
    const root = tmpDir('pm-pii-')
    if (yaml !== undefined) { fs.mkdirSync(path.join(root, '.proofmesh')); fs.writeFileSync(path.join(root, '.proofmesh/pii.yaml'), yaml) }
    return loadPiiRules(root, 'repo')
  }

  it('FR4502 the default name rules tag email, phone, ssn, iban and date of birth in snake, camel and Pascal case, and leave plain words alone', () => {
    const r = rules()
    const tags = (n: string) => classify(n, [], r)?.tags
    expect(tags('email')).toEqual(['email'])
    expect(tags('EmailAddress')).toEqual(['email'])
    expect(tags('phone_number')).toEqual(['phone'])
    expect(tags('ssn')).toEqual(['ssn'])
    expect(tags('customerIban')).toEqual(['iban'])
    expect(tags('DateOfBirth')).toEqual(['date_of_birth'])
    expect(tags('date_of_birth')).toEqual(['date_of_birth'])
    for (const plain of ['notes', 'price', 'dobson', 'phonetics', 'id']) expect(tags(plain), plain).toBeUndefined()
    expect(classify('Notes', ['PersonalData'], r)).toEqual({ tags: ['personal_data'], basis: 'declared', sources: ['annotation:PersonalData'] })
  })

  it('FR4507 pii.yaml adds annotations and name rules, turns the defaults off, exempts names, and an invalid file is refused', () => {
    const r = rules('schema_version: "0.1"\nannotations: [Gdpr]\nnames:\n  - tag: customer_ref\n    pattern: "cust_ref|client_ref"\nignore: [email_template]\n')
    expect(r.annotations).toEqual(['PersonalData', 'ProtectedPersonalData', 'Gdpr'])
    expect(classify('ClientRef', [], r)?.tags).toEqual(['customer_ref'])
    expect(classify('email_template', [], r)).toBeUndefined()
    expect(classify('email_template', ['Gdpr'], r)?.basis).toBe('declared')
    const off = rules('schema_version: "0.1"\ndefaults: false\n')
    expect(classify('email', [], off)).toBeUndefined()
    expect(() => rules('schema_version: "0.1"\nannotations: [123]\n')).toThrow(/not a PII rule file 0.1/)
    expect(() => rules('schema_version: "0.1"\nnames:\n  - tag: x\n    pattern: "("\n')).toThrow(/not a regular expression/)
  })
})

describe('FR4503 FR4504 FR4505 PII column tags in TypeScript (fixtures/ts-pii)', () => {
  const E = expectedFor('ts-pii')
  let dataDir: string
  beforeAll(async () => { ({ dataDir } = await indexedDataDir(fixtureRepo('ts-pii'))) }, 180000)

  it('FR4503 a decorator pii.yaml names tags a TypeORM member as declared, names tag the others, and the DDL column symbols carry the same tags', () => {
    const t = reach(dataDir, E.table)
    const pii = t.data.tables[0]!.pii!
    expect(pii.columns.map((c) => ({ column: c.column, tags: c.tags, basis: c.basis, member: c.property?.qualified_name }))).toEqual(E.columns)
    expect(pii.columns.every((c) => c.column_symbol)).toBe(true)
    expect(readers(pii.endpoints)).toEqual(E.static_readers)
    expect(t.data.tables[0]!.schema!.columns.filter((c) => c.pii).map((c) => `${c.name}:${c.pii!.basis}`)).toEqual(['display_name:declared', 'email:inferred', 'date_of_birth:inferred'])
  })

  it('FR4505 get_symbol on a column symbol carries the tag, and on a column that is not personal none', () => {
    const tag = (column: string) => {
      const id = (tool(dataDir, 'find_symbols', { text: `users.${column}`, kinds: ['field'] }).data.symbols as Array<{ id: string; qualified_name: string }>).find((s) => s.qualified_name === `users.${column}`)!.id
      return (tool(dataDir, 'get_symbol', { symbol_id: id }).data.symbol as { pii?: { tags: string[]; basis: string } }).pii
    }
    expect(tag('display_name')).toMatchObject({ tags: ['pii'], basis: 'declared' })
    expect(tag('date_of_birth')).toMatchObject({ tags: ['date_of_birth'], basis: 'inferred' })
    expect(tag('plan')).toBeUndefined()
    expect(findings(dataDir).map((f) => `${f.symbol?.qualified_name} ${f.level}`)).toEqual(['GET users/contact note', 'GET users/label warning'])
  })
})

describe('FR4508 FR4509 PII tags in entity exports fall under the allowlist', () => {
  it('a table record carries its columns\' tags only when the allowlist lets tables leave, and never a column name', async () => {
    const { dataDir, repoId } = await indexedDataDir(fixtureRepo('cs-pii'))
    const out = tmpDir('pm-pii-export-')
    const run = (file: string, ...flags: string[]) => {
      const r = cli(['--data-dir', dataDir, 'export', repoId, '--format', 'entities', '--out', path.join(out, file), ...flags])
      expect(r.status, r.stderr).toBe(0)
      return fs.readFileSync(path.join(out, file), 'utf8')
    }
    const withheld = run('default.jsonl')
    expect(withheld).not.toMatch(/"pii"|personal_data|Customers|FullName/)
    const allowed = run('names.jsonl', '--include-names')
    const table = allowed.trim().split('\n').map((l) => JSON.parse(l) as { kind?: string; name?: string; pii?: string[] }).find((r) => r.kind === 'table' && r.name === 'Customers')!
    expect(table.pii).toEqual(['email', 'name', 'personal_data', 'phone', 'protected_personal_data', 'sensitive'])
    expect(allowed).not.toMatch(/FullName|TaxReference|PhoneNumber/)
    expect(allowed.trim().split('\n').map((l) => JSON.parse(l) as { kind?: string; name?: string; pii?: string[] }).find((r) => r.kind === 'table' && r.name === 'Products')!.pii).toBeUndefined()
  }, 240000)
})
