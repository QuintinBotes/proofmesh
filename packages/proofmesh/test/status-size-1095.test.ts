import { beforeAll, describe, expect, it } from 'vitest'
import { cli, indexedRepo, tool } from './helpers.js'

// A ring of N Maven modules, each declaring and binding the next: one module cycle with at least N edges.
const N = 12
const name = (i: number) => `m${i % N}`
const pom = (i: number) => `<?xml version="1.0"?>\n<project>\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>g</groupId>\n  <artifactId>${name(i)}</artifactId>\n  <version>1</version>\n  <dependencies>\n    <dependency>\n      <groupId>g</groupId>\n      <artifactId>${name(i + 1)}</artifactId>\n      <version>1</version>\n    </dependency>\n  </dependencies>\n</project>\n`
const unit = (i: number) => `package ${name(i)};\n\nimport ${name(i + 1)}.Peer;\n\npublic class Peer {\n    void go() {\n        new ${name(i + 1)}.Peer();\n    }\n}\n`
type Cycle = { edges: unknown[] }
let dataDir: string

describe('FR10923 FR10924 FR10925 status answers whatever the inventory size (#1095)', () => {
  beforeAll(async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < N; i++) { files[`${name(i)}/pom.xml`] = pom(i); files[`${name(i)}/src/main/java/${name(i)}/Peer.java`] = unit(i) }
    dataDir = (await indexedRepo(files)).dataDir
  }, 240000)

  it('names the first 10 edges of a cycle in its warning and leaves the rest to module_cycles', () => {
    const env = tool(dataDir, 'workspace_status')
    const edges = (env.data.module_cycles as Cycle[])[0]!.edges.length
    expect(edges).toBeGreaterThan(10)
    const warning = env.limitations.find((l) => l.startsWith('Warning'))!
    expect(warning.match(/ site/g)).toHaveLength(10)
    expect(warning).toContain(`and ${edges - 10} more in module_cycles`)
  })

  it('cuts cycle edges, then the other lists, and languages last, to fit max_bytes instead of refusing', () => {
    const full = tool(dataDir, 'workspace_status', { limits: { max_bytes: 1048576 } })
    const cycle = JSON.stringify(full.data.module_cycles).length
    const env = tool(dataDir, 'workspace_status', { limits: { max_bytes: JSON.stringify(full).length - Math.floor(cycle / 2) } })
    expect(env.completion).toMatchObject({ truncated: true, stop_reasons: ['max_bytes'] })
    expect((env.data.module_cycles as Cycle[])[0]!.edges.length).toBeLessThan((full.data.module_cycles as Cycle[])[0]!.edges.length)
    expect(env.data.languages).toEqual(full.data.languages)
    // Below what the cycle and the other lists hold, languages are cut too, and the answer still comes.
    const small = tool(dataDir, 'workspace_status', { limits: { max_bytes: JSON.stringify(env).length - cycle - 200 } })
    expect((small.data.languages as unknown[]).length).toBeLessThan((full.data.languages as unknown[]).length)
    expect(small.completion.truncated).toBe(true)
  })

  it('has the CLI status ask for the largest byte budget', () => {
    const res = cli(['--data-dir', dataDir, 'status', '--json'])
    expect(res.status, res.stderr).toBe(0)
    expect(JSON.parse(res.stdout).limits.applied.max_bytes).toBe(1048576)
  })
})
