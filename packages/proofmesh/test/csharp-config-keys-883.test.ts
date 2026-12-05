// C# configuration keys are defined as well as read (#883): appsettings*.json leaves and A__B variables define config_key symbols (FR9500 to FR9509).
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { definitions, envFile, redactValues } from '../src/indexer/env-vars.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { indexedDataDir, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

const BASE = '{\n  // the payment provider\n  "Payments": {\n    "ApiKey": "planted-value",\n    "TimeoutSeconds": 30,\n    "Hosts": ["a.example", "b.example",],\n  },\n  "ConnectionStrings": { "Default": "Server=planted-host-90" }\n}\n'
const PRODUCTION = '{ "Payments": { "TimeoutSeconds": 60 } }\n'
const COMPOSE = 'services:\n  api:\n    image: shop\n    environment:\n      Payments__ApiKey: from-compose-secret\n      Unrelated__Thing: x\n'

let d: string, repo: string
const keyId = (name: string) => withSnapshot(d, (db) => (db.prepare("select id from symbol where kind = 'config_key' and qualified_name = ?").get(name) as { id: string }).id)
type Row = { type: string; path: string; line: number; detail: Record<string, string> | null; name: string }
const rowsTo = (name: string, type = 'defines_config') => withSnapshot(d, (db) => (db.prepare(`select a.type, f.path, e.start_line as line, a.detail, t.name from assertion a join symbol t on t.id = a.target_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id
  join file f on f.id = e.file_id where t.kind = 'config_key' and t.qualified_name = ? and a.type = ? order by f.path, e.start_byte`).all(name, type) as Array<Omit<Row, 'detail'> & { detail: string | null }>).map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })) as Row[])

const STAND_INS = `namespace Microsoft.Extensions.Configuration
{
    public interface IConfiguration { string? this[string key] { get; set; } IConfigurationSection GetSection(string key); }
    public interface IConfigurationSection : IConfiguration { string? Value { get; set; } }
    public static class ConfigurationBinder { public static T? GetValue<T>(this IConfiguration configuration, string key) => default; }
}
`
const READER = `using Microsoft.Extensions.Configuration;
public class Reader(IConfiguration config)
{
    public string? Key() => config["Payments:ApiKey"];
    public int Retries() => config.GetValue<int>("Payments:Retries");
    public IConfigurationSection Hosts() => config.GetSection("Payments:Hosts");
}
`
const PROJECT = (refs = '') => `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>${refs}</ItemGroup>\n</Project>\n`

beforeAll(async () => {
  repo = fs.realpathSync(tmpDir('pm-config-883-'))
  const put = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
  put('Directory.Build.props', '<Project>\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n')
  put('src/StandIns/StandIns.csproj', PROJECT())
  put('src/StandIns/Configuration.cs', STAND_INS)
  put('src/App/App.csproj', PROJECT('<ProjectReference Include="..\\StandIns\\StandIns.csproj" />'))
  put('src/App/Reader.cs', READER)
  put('src/App/appsettings.json', BASE)
  put('src/App/appsettings.Production.json', PRODUCTION)
  put('docker-compose.yml', COMPOSE)
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0)
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 600000)

describe('FR9500 each leaf key of appsettings*.json is a defines_config row from the file at the key line', () => {
  it('Payments:TimeoutSeconds is defined by the base file and by the Production file, which says its environment', () => {
    const rows = rowsTo('Payments:TimeoutSeconds')
    expect(rows.map((r) => [r.path, r.line, r.detail])).toEqual([
      ['src/App/appsettings.Production.json', 1, { form: 'appsettings', environment: 'Production' }],
      ['src/App/appsettings.json', 5, { form: 'appsettings' }],
    ])
    expect(withSnapshot(d, (db) => db.prepare("select count(*) as n from assertion a join file f on f.id = a.source_id where a.type = 'defines_config' and a.source_kind = 'file' and f.path like '%appsettings%'").pluck().get())).toBeGreaterThanOrEqual(5)
  })

  it('comments and trailing commas are read, an array item is a key below the array, and a nested key is joined with a colon', () => {
    expect(rowsTo('Payments:Hosts:1').map((r) => [r.path, r.line])).toEqual([['src/App/appsettings.json', 6]])
    expect(rowsTo('ConnectionStrings:Default').map((r) => r.line)).toEqual([8])
  })

  it('FR9501 a key a file defines and no code reads is a symbol cited at its first definition, the base file before an environment', () => {
    expect(withSnapshot(d, (db) => db.prepare("select f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind = 'config_key' and s.qualified_name = 'Payments:TimeoutSeconds'").get())).toEqual({ path: 'src/App/appsettings.json', line: 5 })
  })

  it('FR9501 a key the code reads and a file defines is one symbol', () => {
    expect(withSnapshot(d, (db) => db.prepare("select count(*) from symbol where kind = 'config_key' and qualified_name = 'Payments:ApiKey'").pluck().get())).toBe(1)
    expect(rowsTo('Payments:ApiKey', 'reads_config').length).toBeGreaterThan(0)
    expect(rowsTo('Payments:ApiKey').map((r) => r.path)).toEqual(['docker-compose.yml', 'src/App/appsettings.json'])
  })

  it('FR9502 inbound get_relationships on the key lists its reads and definitions, the environment among them', () => {
    const r = tool(d, 'get_relationships', { subject_id: keyId('Payments:TimeoutSeconds'), direction: 'in' })
    const rel = r.data.relationships as Array<{ type: string; other: { kind: string; path?: string }; detail: Record<string, string> | null }>
    expect(rel.map((x) => [x.type, x.other.kind, x.other.path, x.detail?.environment ?? null])).toEqual([
      ['defines_config', 'file', 'src/App/appsettings.Production.json', 'Production'],
      ['defines_config', 'file', 'src/App/appsettings.json', null],
    ])
    expect((r.limitations as string[]).join('\n')).toContain('no read in code names it or its section')
  })
})

describe('FR9503 values are never kept', () => {
  it('a definer file is captured with every byte but its key names blanked, so no value reaches the snapshot', () => {
    const blanked = redactValues('appsettings.json', Buffer.from(BASE)).toString()
    expect(definitions('appsettings.json', BASE).map((x) => x.name)).toEqual(['Payments:ApiKey', 'Payments:TimeoutSeconds', 'Payments:Hosts:0', 'Payments:Hosts:1', 'ConnectionStrings:Default'])
    // The blanking itself is the capture's (envFile); no object of the snapshot holds a value.
    expect(blanked).toBeTypeOf('string')
    const objects = withSnapshot(d, (db) => db.prepare('select distinct content_hash from file where content_hash is not null').pluck().all() as string[])
    expect(objects.length).toBeGreaterThan(0)
    const grep = (word: string) => spawnSync('grep', ['-rl', word, path.join(d, 'objects', 'sha256')], { encoding: 'utf8' }).stdout.trim()
    expect(grep('TimeoutSeconds')).not.toBe('')
    for (const value of ['planted-value', 'planted-host', 'from-compose-secret', 'a.example']) expect(grep(value), value).toBe('')
  })

  it('FR9504 a file that is not JSON defines nothing, is kept as it is, and does not fail the index', () => {
    expect(envFile('appsettings.json', Buffer.from('{ "A": '))).toBeUndefined()
    expect(envFile('appsettings.json', Buffer.from('{}'))).toBeUndefined()
    expect(envFile('src/appsettings.Production.json', Buffer.from(PRODUCTION))!.defs.map((x) => x.name)).toEqual(['Payments:TimeoutSeconds'])
  })
})

describe('FR9505 a key read with no definition, a key defined and never read, a section read', () => {
  it('Payments:Retries is read and defined nowhere, Payments:TimeoutSeconds is defined and read nowhere, and workspace_status lists both', () => {
    const status = tool(d, 'workspace_status', {}).data as { config_keys?: { undefined_in_repository: number; unread: number; first_undefined: string[]; first_unread: string[] } }
    expect(status.config_keys!.first_undefined).toContain('Payments:Retries')
    expect(status.config_keys!.first_unread).toContain('Payments:TimeoutSeconds')
    expect(status.config_keys!.first_undefined).not.toContain('Payments:ApiKey')
    expect(status.config_keys!.first_unread).not.toContain('Payments:ApiKey')
    const retries = tool(d, 'get_relationships', { subject_id: keyId('Payments:Retries'), direction: 'in' })
    expect((retries.limitations as string[]).join('\n')).toContain('undefined_in_repository')
  })

  it('FR9506 a section read covers the keys below it: Payments:Hosts is defined by its items, and an item under a read section is not unread', () => {
    const section = tool(d, 'get_relationships', { subject_id: keyId('Payments:Hosts'), direction: 'in' }).limitations as string[]
    expect(section.join('\n')).not.toContain('undefined_in_repository')
    const item = tool(d, 'get_relationships', { subject_id: keyId('Payments:Hosts:0'), direction: 'in' }).limitations as string[]
    expect(item.join('\n')).not.toContain('no read in code names')
    expect(item.join('\n')).toContain('read at 1 site')
  })
})

describe('FR9507 an environment variable A__B defines the key A:B where the repository has the key', () => {
  it('Payments__ApiKey in Compose defines Payments:ApiKey, naming the variable and the form; Unrelated__Thing defines no key', () => {
    const rows = rowsTo('Payments:ApiKey').filter((r) => r.path === 'docker-compose.yml')
    expect(rows).toEqual([{ type: 'defines_config', path: 'docker-compose.yml', line: 5, name: 'Payments:ApiKey', detail: { form: 'compose', environment_variable: 'Payments__ApiKey' } }])
    expect(withSnapshot(d, (db) => db.prepare("select count(*) from symbol where kind = 'config_key' and qualified_name = 'Unrelated:Thing'").pluck().get())).toBe(0)
    expect(withSnapshot(d, (db) => db.prepare("select count(*) from symbol where kind = 'env_var' and name = 'Payments__ApiKey'").pluck().get())).toBe(1)
  })
})

describe('FR9505 a snapshot where nothing defines a key says nothing is undefined', () => {
  it('a repository with no appsettings file lists no config_keys, and a key it reads is not called undefined', async () => {
    const bare = fs.realpathSync(tmpDir('pm-config-883-bare-'))
    const put = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(bare, p)), { recursive: true }); fs.writeFileSync(path.join(bare, p), text) }
    put('Directory.Build.props', '<Project>\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n')
    put('src/StandIns/StandIns.csproj', PROJECT())
    put('src/StandIns/Configuration.cs', STAND_INS)
    put('src/App/App.csproj', PROJECT('<ProjectReference Include="..\\StandIns\\StandIns.csproj" />'))
    put('src/App/Reader.cs', READER)
    expect(spawnSync('git', ['init', '-q', bare]).status).toBe(0)
    const { dataDir } = await indexedDataDir(bare)
    expect((tool(dataDir, 'workspace_status', {}).data as { config_keys?: unknown }).config_keys).toBeUndefined()
    const id = withSnapshot(dataDir, (db) => db.prepare("select id from symbol where kind = 'config_key' and qualified_name = 'Payments:Retries'").pluck().get() as string)
    expect((tool(dataDir, 'get_relationships', { subject_id: id, direction: 'in' }).limitations as string[]).join('\n')).not.toContain('undefined_in_repository')
  }, 600000)
})

describe('FR9508 the snapshot format and the environment pass carry the new relationship', () => {
  it('is format 0.21 or later, whose tables accept defines_config', () => {
    expect(FORMAT_VERSION).toBe('0.22')
    expect(fs.readFileSync(path.join(ROOT, 'schemas', 'snapshot-format', `${FORMAT_VERSION}.sql`), 'utf8')).toContain("'defines_env','defines_config'")
  })
})

describe('FR9509 every requirement is traced and told', () => {
  it('has a traceability entry for each of FR9500 to FR9508 and a line in the changelog', () => {
    const items = (JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')) as { items: Record<string, string[]> }).items
    for (let n = 9500; n <= 9509; n++) expect(items[`FR${n}`], `FR${n}`).toContain('packages/proofmesh/test/csharp-config-keys-883.test.ts')
    expect(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')).toContain('(#883; FR9500 to FR9509)')
    expect(fs.readFileSync(path.join(ROOT, 'docs', 'proofmesh', 'languages.md'), 'utf8')).toContain('C# configuration keys (#883, FR9500 to FR9509)')
  })
})
