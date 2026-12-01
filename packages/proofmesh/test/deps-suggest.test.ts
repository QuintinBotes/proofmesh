import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLI, cli, tmpDir } from './helpers.js'

const PLUGIN = path.join(import.meta.dirname, '..', '..', 'proofmesh-plugin')
const FAKE_GH = path.join(import.meta.dirname, 'fake-gh')
const put = (root: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text) }

/** A synthetic repository whose dependencies' metadata sits on disk, with a fake home holding the NuGet, Cargo and Maven caches. Nothing is real or fetched. */
function world(opts: { origin?: string; services?: string } = {}) {
  const repo = path.join(tmpDir('pm-deps-'), 'shop'), home = tmpDir('pm-home-')
  put(repo, 'client.ts', 'export class Client {}\n')
  put(repo, 'package.json', JSON.stringify({ name: 'shop', version: '1.0.0', dependencies: { 'fake-widgets': '^1.0.0', '@fake/tools': '2.0.0', 'no-metadata': '1.0.0' } }))
  put(repo, 'node_modules/fake-widgets/package.json', JSON.stringify({ name: 'fake-widgets', repository: { type: 'git', url: 'git+https://github.com/widget-co/fake-widgets.git' } }))
  put(repo, 'node_modules/@fake/tools/package.json', JSON.stringify({ name: '@fake/tools', repository: 'tool-co/tools' }))
  put(repo, 'node_modules/no-metadata/package.json', JSON.stringify({ name: 'no-metadata' }))
  put(repo, 'go.mod', 'module example.com/shop\n\ngo 1.22\n\nrequire github.com/gopher-co/fakego v1.2.3\n')
  put(repo, 'Cargo.toml', '[package]\nname = "shop"\nversion = "0.1.0"\n\n[dependencies]\nfakecrate = "1.0"\n')
  put(repo, 'pyproject.toml', '[project]\nname = "shop"\nversion = "0.1.0"\ndependencies = ["Fake_Py>=1.0"]\n')
  put(repo, 'pom.xml', '<project><modelVersion>4.0.0</modelVersion><groupId>co.shop</groupId><artifactId>shop</artifactId><version>1</version><dependencies><dependency><groupId>org.fake</groupId><artifactId>jar</artifactId><version>3.1</version></dependency></dependencies></project>')
  put(repo, '.venv/lib/python3.12/site-packages/fake_py-1.4.dist-info/METADATA', 'Metadata-Version: 2.1\nName: fake-py\nVersion: 1.4\nProject-URL: Documentation, https://docs.example.com/fake-py\nProject-URL: Source, https://github.com/py-co/fake-py\n')
  put(home, '.cargo/registry/src/index.crates.io-0/fakecrate-1.0.2/Cargo.toml', '[package]\nname = "fakecrate"\nrepository = "https://github.com/crate-co/fakecrate"\n')
  put(home, '.m2/repository/org/fake/jar/3.1/jar-3.1.pom', '<project><scm><connection>scm:git:git@github.com:jar-co/fake-jar.git</connection><url>https://example.com/x</url></scm></project>')
  if (opts.services) put(repo, '.proofmesh/services.yaml', opts.services)
  if (opts.origin) for (const args of [['init', '-q'], ['remote', 'add', 'origin', opts.origin]]) expect(spawnSync('git', ['-C', repo, ...args]).status).toBe(0)
  const data = tmpDir('pm-data-')
  const gh = tmpDir('pm-gh-'), log = path.join(gh, 'log')
  fs.writeFileSync(log, '')
  const env = { HOME: home, NUGET_PACKAGES: path.join(home, '.nuget', 'packages'), CARGO_HOME: path.join(home, '.cargo'), PROOFMESH_TS_ADAPTER: path.join(import.meta.dirname, 'fake-adapters', 'service.mjs'), PATH: `${FAKE_GH}:${process.env.PATH}`, GH_LOG: log, GH_ANSWERS: path.join(gh, 'answers.json') }
  fs.writeFileSync(env.GH_ANSWERS, '{}')
  const run = (...args: string[]) => cli(['--data-dir', data, ...args], env)
  expect(run('init').status).toBe(0)
  return { repo, home, data, env, run, ghCalls: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) }
}

describe('FR5000 FR5002 FR5005 deps suggest resolves source repositories offline from metadata on disk, each row citing its file', () => {
  const w = world({ origin: 'https://github.com/acme/shop.git' })
  const sugg = () => { const r = w.run('deps', 'suggest', 'shop', '--json'); expect(r.status, r.stderr).toBe(0); return JSON.parse(r.stdout) }
  it('npm, Go, Cargo, PyPI and Maven rows name the file they came from, the service is inferred from the origin org, and nothing is fetched', () => {
    expect(w.run('repo', 'add', w.repo).status).toBe(0)
    const idx = w.run('index', 'shop')
    expect(idx.status, idx.stderr).toBe(0)
    // The first index offers the list, with the command that accepts; it did not clone.
    expect(idx.stdout).toContain('nothing is cloned unless you accept')
    expect(idx.stdout).toContain('proofmesh deps add acme/billing --from shop --into <dir>')
    const d = sugg()
    const rows = Object.fromEntries(d.suggestions.map((s: any) => [s.repository, s]))
    expect(Object.keys(rows).sort()).toEqual(['acme/billing', 'crate-co/fakecrate', 'gopher-co/fakego', 'jar-co/fake-jar', 'py-co/fake-py', 'tool-co/tools', 'widget-co/fake-widgets'])
    const cites = (repo: string) => rows[repo].reaches.map((r: any) => [r.kind, r.name, r.source, r.inferred])
    expect(cites('widget-co/fake-widgets')).toEqual([['package', 'fake-widgets', 'node_modules/fake-widgets/package.json', false]])
    expect(cites('tool-co/tools')).toEqual([['package', '@fake/tools', 'node_modules/@fake/tools/package.json', false]])
    expect(cites('gopher-co/fakego')).toEqual([['package', 'github.com/gopher-co/fakego', 'go.mod', false]])
    expect(cites('crate-co/fakecrate')).toEqual([['package', 'fakecrate', path.join(w.home, '.cargo/registry/src/index.crates.io-0/fakecrate-1.0.2/Cargo.toml'), false]])
    expect(cites('py-co/fake-py')).toEqual([['package', 'Fake_Py', '.venv/lib/python3.12/site-packages/fake_py-1.4.dist-info/METADATA', false]])
    expect(cites('jar-co/fake-jar')).toEqual([['package', 'org.fake:jar', path.join(w.home, '.m2/repository/org/fake/jar/3.1/jar-3.1.pom'), false]])
    // The service no member is: only its name matches the org, so it is marked inferred.
    expect(rows['acme/billing']).toMatchObject({ github: 'github.com/acme/billing', sites: 1, inferred: true, reaches: [{ kind: 'service', name: 'BillingService', source: 'service name', inferred: true }] })
    expect(w.ghCalls()).toEqual([])
    const text = w.run('deps', 'suggest', 'shop').stdout
    expect(text).toContain('1 call site reach BillingService (github.com/acme/billing) inferred')
    expect(text).not.toContain('no-metadata')
  }, 240000)

  it('declining remembers: the repository is not suggested again, and nothing was cloned', () => {
    expect(w.run('deps', 'decline', 'shop', 'tool-co/tools').status).toBe(0)
    expect(sugg().suggestions.map((s: any) => s.repository)).not.toContain('tool-co/tools')
    expect(sugg().declined).toBe(1)
    expect(w.ghCalls()).toEqual([])
  })
})

describe('FR5001 the service identity map names a service repository, and a service with no org or map entry is not guessed', () => {
  it('a declared owner/name is not inferred; with no org or origin a bare service name gets no repository', () => {
    const map = 'schema_version: "0.1"\nservices:\n  - id: service:acme/billing\n    repository: acme/payments-core\n    aliases: [BillingService]\n'
    const w = world({ services: map })
    expect(w.run('repo', 'add', w.repo).status).toBe(0)
    expect(w.run('index', 'shop').status).toBe(0)
    const d = JSON.parse(w.run('deps', 'suggest', 'shop', '--json').stdout)
    expect(d.suggestions.find((s: any) => s.repository === 'acme/payments-core')).toMatchObject({ inferred: false, reaches: [{ kind: 'service', name: 'BillingService', source: 'shop:.proofmesh/services.yaml', via: 'service map' }] })
    const bare = world()
    expect(bare.run('repo', 'add', bare.repo).status).toBe(0)
    expect(bare.run('index', 'shop').status).toBe(0)
    expect(JSON.parse(bare.run('deps', 'suggest', 'shop', '--json').stdout).suggestions.some((s: any) => s.reaches.some((r: any) => r.kind === 'service'))).toBe(false)
    expect(JSON.parse(bare.run('deps', 'suggest', 'shop', '--json', '--org', 'zed').stdout).suggestions.find((s: any) => s.repository === 'zed/billing').inferred).toBe(true)
  }, 240000)
})

describe('FR5003 deps add clones only on command, with the person\'s own credentials, then registers, indexes, adds to the workspace and links', () => {
  it('index never clones; add does, through gh, and the workspace holds both repositories', () => {
    const w = world({ origin: 'https://github.com/acme/shop.git' })
    expect(w.run('repo', 'add', w.repo).status).toBe(0)
    expect(w.run('index', 'shop').status).toBe(0)
    expect(w.ghCalls()).toEqual([])
    const into = tmpDir('pm-into-')
    // The stub gh makes an empty git-marked directory; give it one source file so it indexes.
    const r = w.run('deps', 'add', 'github.com/acme/billing', '--from', 'shop', '--into', into)
    expect(r.stdout + r.stderr).toContain('cloned acme/billing')
    expect(w.ghCalls()).toEqual([`repo clone acme/billing ${path.join(into, 'billing')}`])
    expect(fs.readFileSync(path.join(into, 'billing', 'CLONED'), 'utf8')).toContain('acme/billing')
    expect(r.stdout).toContain('registered billing')
    expect(r.stdout).toContain('added billing to workspace shop')
    expect(r.stdout).toMatch(/link file \w+ (sealed|unchanged) for workspace shop/)
    const ws = w.run('workspace', 'list').stdout
    expect(ws).toContain('shop')
    expect(ws).toContain('billing')
    // Billing is now a member, so it is no longer suggested.
    expect(JSON.parse(w.run('deps', 'suggest', 'shop', '--json').stdout).suggestions.some((s: any) => s.repository === 'acme/billing')).toBe(false)
  }, 240000)

  it('refuses a name that is not owner/repo and clones nothing', () => {
    const w = world()
    const r = w.run('deps', 'add', 'not a repo', '--into', tmpDir())
    expect(r.status).not.toBe(0)
    expect(w.ghCalls()).toEqual([])
  })
})

describe('FR5000 NuGet sources come from the nuspec in the NuGet cache: repository first, then projectUrl', () => {
  it('reads the cached nuspec of the declared version, falling back to the highest cached one', async () => {
    const { RESOLVERS } = await import('../src/discover/deps.js')
    const cache = tmpDir('pm-nuget-')
    put(cache, 'fake.lib/1.0.0/fake.lib.nuspec', '<package><metadata><projectUrl>https://github.com/old-co/fake-lib</projectUrl></metadata></package>')
    put(cache, 'fake.lib/2.1.0/fake.lib.nuspec', '<package><metadata><repository type="git" url="https://github.com/nu-co/fake-lib.git" /><projectUrl>https://example.com/lib</projectUrl></metadata></package>')
    put(cache, 'only.url/1.0.0/only.url.nuspec', '<package><metadata><projectUrl>https://github.com/url-co/only-url</projectUrl></metadata></package>')
    put(cache, 'elsewhere/1.0.0/elsewhere.nuspec', '<package><metadata><projectUrl>https://example.com/x</projectUrl></metadata></package>')
    process.env.NUGET_PACKAGES = cache
    try {
      const dep = (name: string, version: string | null) => ({ module: 'nuget', name, version, site: 'a.csproj' })
      expect(RESOLVERS.nuget!(dep('Fake.Lib', null), '/x')).toEqual({ github: 'nu-co/fake-lib', file: path.join(cache, 'fake.lib/2.1.0/fake.lib.nuspec') })
      expect(RESOLVERS.nuget!(dep('Fake.Lib', '1.0.0'), '/x')?.github).toBe('old-co/fake-lib')
      expect(RESOLVERS.nuget!(dep('Only.Url', '1.0.0'), '/x')?.github).toBe('url-co/only-url')
      expect(RESOLVERS.nuget!(dep('Elsewhere', null), '/x')).toBeNull()
      expect(RESOLVERS.nuget!(dep('Absent', null), '/x')).toBeNull()
    } finally { delete process.env.NUGET_PACKAGES }
  })
})

describe("FR5004 the plugin's SessionStart hook offers the top suggestions once, with the command to accept, and clones nothing", () => {
  it('names the top three, shows them to the person, stays silent the second time, and leaves gh uncalled', () => {
    const w = world({ origin: 'https://github.com/acme/shop.git' })
    expect(w.run('repo', 'add', w.repo).status).toBe(0)
    expect(w.run('index', 'shop').status).toBe(0)
    const shim = tmpDir('pm-plugin-bin-'), state = tmpDir('pm-plugin-state-')
    fs.writeFileSync(path.join(shim, 'proofmesh'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 })
    const session = () => spawnSync(process.execPath, [path.join(PLUGIN, 'hooks', 'fresh.mjs'), 'session'], { input: JSON.stringify({ cwd: w.repo }), encoding: 'utf8', env: { ...process.env, ...w.env, PATH: `${shim}:${w.env.PATH}`, PROOFMESH_DATA_DIR: w.data, PROOFMESH_HOOK_STATE: state } })
    const first = JSON.parse(session().stdout)
    expect(first.systemMessage).toContain('reach BillingService (github.com/acme/billing, inferred)')
    expect(first.hookSpecificOutput.additionalContext).toContain('proofmesh deps add <owner/repo> --from shop --into <dir>')
    expect(first.hookSpecificOutput.additionalContext).toContain('Nothing is cloned until then')
    expect(first.hookSpecificOutput.additionalContext.match(/ reach /g)).toHaveLength(3)
    const second = JSON.parse(session().stdout)
    expect(second.systemMessage).toBeUndefined()
    expect(second.hookSpecificOutput.additionalContext).not.toContain('deps add')
    expect(w.ghCalls()).toEqual([])
  }, 240000)
})
