import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { replayFacts } from '../src/indexer/fact-cache.js'
import { cli, indexedDataDir, indexedRepo, rows, withSnapshot } from './helpers.js'

const leaf = 'Lib/Extensions.cs'
const source = 'namespace Demo; public static class Extensions { public static int Measure(this string value) => value.Length; }\n'
const repoFiles = {
  'Lib/Lib.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
  'App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>',
  [leaf]: source,
  'Lib/Peer.cs': 'namespace Demo; public class Peer { public int Run() => "peer".Measure(); }',
  'App/Caller.cs': 'namespace Demo; public class Caller { public int Run() => "caller".Measure(); }',
}

const dump = (dataDir: string, snapshotId: string) => {
  const result = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

describe('FR3053 A16 C# compilation inputs and incremental snapshots', () => {
  it('replays peer and dependent project facts after a trailing comment and patches the same rows a clean index seals', async () => {
    const { repo, dataDir } = await indexedRepo(repoFiles)
    const before = withSnapshot(dataDir, replayFacts)
    expect(before.map((r) => r.adapter)).toEqual(['csharp', 'csharp', 'csharp'])
    expect(withSnapshot(dataDir, (db) => rows(db, 'calls').filter((r) => r.to === 'Demo.Extensions.Measure').map((r) => r.from)))
      .toEqual(['Demo.Caller.Run', 'Demo.Peer.Run'])

    fs.appendFileSync(path.join(repo, leaf), '// A trailing note.\n')
    const result = cli(['--data-dir', dataDir, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('reused the facts of 2 of 3 files')
    expect(result.stderr).toMatch(/"msg":"patch writes the files whose facts changed","files":1/)
    expect(result.stderr).not.toContain('snapshot not patched; building it whole')
    const after = withSnapshot(dataDir, replayFacts)
    expect(after.filter((r) => r.path !== leaf)).toEqual(before.filter((r) => r.path !== leaf))
    expect(after.find((r) => r.path === leaf)?.object).not.toBe(before.find((r) => r.path === leaf)?.object)

    const snapshotId = /snapshot (snap_\w+) published/.exec(result.stdout)![1]!
    const clean = await indexedDataDir(repo)
    expect(clean.snapshotId).toBe(snapshotId)
    expect(dump(dataDir, snapshotId)).toBe(dump(clean.dataDir, snapshotId))

    // A comment before the declaration moves it but not its local ID (FR7860), so both callers keep their facts and bind to where it is now.
    fs.writeFileSync(path.join(repo, leaf), `// Before the declaration.\n${source}`)
    const moved = cli(['--data-dir', dataDir, 'index', repo])
    expect(moved.status, moved.stderr).toBe(0)
    const changed = withSnapshot(dataDir, replayFacts)
    for (const fact of after) expect(changed.find((r) => r.path === fact.path)?.input === fact.input).toBe(fact.path !== leaf)
    const rebuilt = await indexedDataDir(repo)
    expect(dump(dataDir, rebuilt.snapshotId)).toBe(dump(rebuilt.dataDir, rebuilt.snapshotId))
  }, 60000)
})
