import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The guide is a page a person reads when something fails, so it must name every code and reason the source can say (#892).
const root = path.resolve(import.meta.dirname, '..', '..', '..')
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8')
const guide = read('docs/proofmesh/troubleshooting.md')
const missing = (names: Iterable<string>) => [...new Set(names)].filter((n) => !guide.includes(n))

describe('FR9710 the troubleshooting guide names every error code', () => {
  it('lists each code of ErrorCode, as code, and no code the type does not have', () => {
    const type = /export type ErrorCode =([^]*?)\n\nexport class/.exec(read('packages/proofmesh/src/core/errors.ts'))![1]!
    const codes = [...type.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!)
    expect(codes.length).toBeGreaterThan(15)
    expect(missing(codes.map((c) => `\`${c}\``))).toEqual([])
    const listed = [...guide.split('\n## ')[1]!.matchAll(/^\| `([A-Z][A-Z_]+)` \|/gm)].map((m) => m[1]!)
    expect(listed.filter((c) => !codes.includes(c))).toEqual([])
  })
})

describe('FR9711 the guide names every census and fallback reason', () => {
  it('lists the reasons the census, the coordinator and the adapters can say', () => {
    const files = ['packages/proofmesh/src/indexer/census.ts', 'packages/proofmesh/src/indexer/coordinator.ts', 'packages/proofmesh/src/indexer/languages.ts', 'adapters/syntax/src/python.ts', 'adapters/csharp/Program.cs']
    const text = files.map(read).join('\n')
    const reasons = [
      ...(text.match(/\b(?:adapter_unavailable|adapter_failed|adapter_changed|scip_stale|scip_revoked)\b/g) ?? []),
      ...(text.match(/\bpyright_[a-z]+\b/g) ?? []),
      // The census's own words for a file that stops: `return 'x'`, `reason: 'x'` and the tests of `reason === 'x'`.
      ...[...read(files[0]!).matchAll(/(?:return|reason:|reason ===|\|\|) '([a-z]+(?:_[a-z]+)+|binary|excluded)'/g)].map((m) => m[1]!),
      'not_in_any_project', 'memory_budget',
    ]
    expect(reasons).toEqual(expect.arrayContaining(['adapter_failed', 'pyright_died', 'no_precise_tier', 'row_cap']))
    expect(missing(reasons)).toEqual([])
  })
})

describe('FR9712 the guide names every reason a snapshot is built whole', () => {
  it('lists each fixed reason and the fixed words of each reason with a name or count in it', () => {
    const patch = read('packages/proofmesh/src/indexer/patch.ts')
    const coordinator = read('packages/proofmesh/src/indexer/coordinator.ts')
    const literals = [
      ...[...patch.matchAll(/\breturn\s*(['`])((?:(?!\1).)*)\1/g)].map((m) => m[2]!),
      ...[...(patch + coordinator).matchAll(/NotPatchable\(\s*(['`])((?:(?!\1).)*)\1/g)].map((m) => m[2]!),
      ...coordinator.split('\n').filter((l) => /const skip =|let builtWhole|builtWhole = '/.test(l)).flatMap((l) => [...l.matchAll(/'([a-z][^']{12,})'/g)].map((m) => m[1]!)),
    ]
    expect(literals.length).toBeGreaterThan(30)
    // The words between the parts that vary ("${path} changed" is "changed"), when they say something on their own.
    const words = literals.flatMap((l) => l.split(/\$\{[^}]*\}/).map((c) => c.trim().replace(/^[,:()\s]+|[,:()\s]+$/g, ''))).filter((c) => c.length >= 12 && !c.includes('$'))
    expect(missing(words)).toEqual([])
  })
})

describe('FR9713 FR9714 the guide covers install failures and is linked', () => {
  it('names the Node, pnpm and dotnet failures and is linked from both READMEs', () => {
    expect(missing(['Node.js 22.14', 'corepack enable', 'dotnet: command not found', 'proofmesh: command not found', 'PROOFMESH_CS_ADAPTER'])).toEqual([])
    for (const readme of ['README.md', 'packages/proofmesh-plugin/README.md']) expect(read(readme)).toMatch(/docs\/proofmesh\/troubleshooting\.md|troubleshooting\.md/)
  })
})
