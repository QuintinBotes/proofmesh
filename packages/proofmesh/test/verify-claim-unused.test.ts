import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT, indexedDataDir, tmpDir, tool } from './helpers.js'

const write = (repo: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t) } }
const FILES = {
  'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}\n',
  'packages/errors/package.json': '{"name":"@lib/errors","main":"dist/index.js"}\n',
  'packages/errors/src/notFoundError.ts': 'export function onlyTested(): number { return 1; }\nexport function usedHelper(): number { return 2; }\nexport function orphan(): number { return 3; }\nexport function maybe(): number { return 4; }\n',
  'packages/errors/src/notFoundError.spec.ts': "import { onlyTested, maybe } from './notFoundError';\ntest('a', () => { onlyTested(); maybe(); });\n",
  'packages/app/package.json': '{"name":"app","dependencies":{"@lib/errors":"workspace:^"}}\n',
  'packages/app/src/b.ts': "import { usedHelper } from '../../errors/src/notFoundError';\nimport { maybe } from '@lib/errors';\nexport const check = () => usedHelper() && maybe();\n",
}
const unused = (dataDir: string, name: string) => tool(dataDir, 'verify_claim', { claim: { statement: `${name} is unused.`, proposition: { type: 'unused', target: { name, path: 'packages/errors/src/notFoundError.ts' } } } }) as any
const semantic = (env: any) => env.data.layers.find((l: any) => l.name === 'semantic')

// FR8383: the three behaviours below are traced and have a changelog line.
// #782: "X is unused" has no source, so verify_claim takes it as one target, answered from the evidence find_unused uses.
describe('FR8380 FR8381 verify_claim takes an unused proposition with a target alone', () => {
  it('supports it for a symbol nothing uses, refutes it for one a resolved call or only a spec reaches, and cites the call', async () => {
    const repo = tmpDir('pm-unusedclaim-')
    write(repo, FILES)
    const { dataDir } = await indexedDataDir(repo)
    const none = unused(dataDir, 'orphan')
    expect([none.data.verdict, semantic(none).outcome]).toEqual(['supported', 'pass'])
    expect(none.limitations.join(' ')).toContain('as find_unused decides')
    const used = unused(dataDir, 'usedHelper')
    expect(used.data.verdict).toBe('refuted')
    expect(used.data.dependencies.assertions.length).toBeGreaterThan(0)
    expect(used.data.dependencies.evidence.length).toBeGreaterThan(0)
    // The claim is stored without a source and replays by its id.
    expect(used.data.proposition.source).toBeUndefined()
    expect((tool(dataDir, 'verify_claim', { claim_id: used.data.claim_id }) as any).data.verdict).toBe('refuted')
    expect(semantic(unused(dataDir, 'onlyTested')).detail).toBe('Only test code uses it.')
  }, 120000)

  it('is inconclusive when an unresolved call names the symbol, and when the symbol is not in the snapshot', async () => {
    const repo = tmpDir('pm-unusedclaim-open-')
    write(repo, FILES)
    const { dataDir } = await indexedDataDir(repo)
    // `maybe` is called by a spec and by a workspace import whose dist is not built, so a production caller is not ruled out (#719).
    const open = unused(dataDir, 'maybe')
    expect(open.data.verdict).toBe('inconclusive')
    expect(semantic(open).detail).toMatch(/unresolved or inferred site/)
    const missing = tool(dataDir, 'verify_claim', { claim: { statement: 'Gone is unused.', proposition: { type: 'unused', target: 'function:gone' } } }) as any
    expect([missing.data.verdict, missing.data.layers.find((l: any) => l.name === 'resolution').outcome]).toEqual(['inconclusive', 'fail'])
  }, 120000)
})

describe('FR8382 the claim tool, its command and its skill agree on how to state an unused claim', () => {
  it('names the unused proposition in the input schema, the verify-claim command and the proofmesh skill', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas/tools/verify_claim.input.schema.json'), 'utf8'))
    expect(schema.properties.claim.properties.proposition.oneOf.some((o: any) => o.properties.type.const === 'unused' && !('source' in o.properties))).toBe(true)
    for (const f of ['commands/verify-claim.md', 'skills/proofmesh/SKILL.md']) expect(fs.readFileSync(path.join(ROOT, 'packages/proofmesh-plugin', f), 'utf8')).toContain('type: "unused"')
  })
})
