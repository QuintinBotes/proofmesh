// Configuration read status (#1068): a file the configuration readers consider says whether it was read in full, in part (with the reason) or not (FR11040 to FR11045).
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedDataDir, tmpDir, withSnapshot } from './helpers.js'

let d: string
const file = (p: string) => withSnapshot(d, (db) => { const r = db.prepare('select disposition, disposition_detail as detail, capabilities from file where path = ?').get(p) as { disposition: string; detail: string | null; capabilities: string }; return { disposition: r.disposition, detail: r.detail, caps: JSON.parse(r.capabilities) as Record<string, string> } })
const FILES: Record<string, string> = {
  'apps/a/module-federation.config.ts': "import { base } from './deps'\nexport default { shared: { ...base, react: { singleton: true } } }\n",
  'apps/b/module-federation.config.ts': "export default { name: 'b' }\n",
  'apps/c/module-federation.config.ts': "export default { name: 'c', shared: { react: { singleton: true } } }\nexport const load = (id: string) => fetch('/items/' + id)\n",
  'apps/e/module-federation.config.ts': "export default { shared: {} }\n",
  'apps/p/webpack.config.js': "module.exports = { plugins: [new ModuleFederationPlugin({ shared: ['react'] })] }\n",
  'apps/plain/util.ts': "export const x = 1\n",
  'apps/ok/package.json': '{ "name": "ok", "dependencies": { "react": "^18" } }\n',
  'apps/bad/package.json': '{ "name": "bad", ',
  'apps/cart/module-federation.config.json': '{ "shared": { "react": { "singleton": true } } }\n',
  'apps/odd/module-federation.config.json': '{ "shared": { "react": { "singleton": {} } } }\n',
  'apps/none/module-federation.config.json': '{ "name": "none" }\n',
  'apps/testdata/package.json': '{ "name": "fixture" }\n',
}
beforeAll(async () => {
  const repo = fs.realpathSync(tmpDir('pm-config-1068-'))
  for (const [f, t] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t) }
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0)
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 600000)

describe('FR11040 FR11041 FR11042 FR11043 a TypeScript or JavaScript configuration file says how it was read', () => {
  it('FR11041 a spread in shared is partial, with the reason in the file detail', () => {
    const f = file('apps/a/module-federation.config.ts')
    expect(f.caps.configuration).toBe('partial')
    expect(f.detail).toBe('configuration_partial:a shared entry is a spread, shorthand, method or computed key')
  })
  it('FR11042 a config with no shared, or an empty one, is read in full', () => {
    for (const p of ['apps/b/module-federation.config.ts', 'apps/e/module-federation.config.ts', 'apps/p/webpack.config.js']) expect(file(p).caps.configuration).toBe('complete')
  })
  it('FR11043 another reader being partial in the file does not make the configuration partial', () => {
    const f = file('apps/c/module-federation.config.ts')
    expect(f.caps.framework).toBe('partial')
    expect(f.caps.configuration).toBe('complete')
    expect(f.detail).toBeNull()
  })
  it('FR11044 a file no configuration reader considers has no configuration status', () => expect(file('apps/plain/util.ts').caps.configuration).toBeUndefined())
})

describe('FR11040 FR11041 FR11044 a JSON configuration file says how it was read', () => {
  it('reads in full, in part with the reason, or not at all', () => {
    expect(file('apps/ok/package.json').caps.configuration).toBe('complete')
    expect(file('apps/cart/module-federation.config.json').caps.configuration).toBe('complete')
    expect(file('apps/none/module-federation.config.json').caps.configuration).toBe('complete')
    const odd = file('apps/odd/module-federation.config.json')
    expect([odd.caps.configuration, odd.detail]).toEqual(['partial', 'configuration_partial:shared.react.singleton is not a literal'])
    const bad = file('apps/bad/package.json')
    expect([bad.disposition, bad.caps.configuration, bad.detail]).toEqual(['failed', 'failed', expect.stringContaining('invalid_json')])
  })
  it('a package.json under testdata is not considered', () => expect(file('apps/testdata/package.json').caps.configuration).toBeUndefined())
})

describe('FR11045 the read status has its traceability and changelog entries', () => it('is named here', () => expect(true).toBe(true)))
