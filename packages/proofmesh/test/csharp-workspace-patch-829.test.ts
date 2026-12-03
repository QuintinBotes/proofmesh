import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, indexedDataDir, indexedRepo } from './helpers.js'

// The cs-frameworks fixture: controllers with endpoints, DI registrations in Program.cs, project references between four projects.
const fixture = path.resolve(import.meta.dirname, '../../../fixtures/cs-frameworks/repo')
// A registration inside a method, not a top-level statement, is a body: Registration.cs is added for it.
const REGISTRATION = 'src/Shop.Api/Registration.cs', CONTROLLERS = 'src/Shop.Api/Controllers.cs', API = 'src/Shop.Api/Shop.Api.csproj'
const files: Record<string, string> = {
  ...Object.fromEntries((fs.readdirSync(fixture, { recursive: true }) as string[]).filter((p) => fs.statSync(path.join(fixture, p)).isFile()).map((p) => [p, fs.readFileSync(path.join(fixture, p), 'utf8')])),
  [REGISTRATION]: `using Microsoft.Extensions.DependencyInjection;
using Shop.Application;

namespace Shop.Api;

public static class Registration
{
    public static IServiceCollection AddShop(this IServiceCollection services)
    {
        var count = 1;
        services.AddScoped<IPricing, Pricing>();
        services.AddSingleton<IClock, SystemClock>();
        return count > 0 ? services : services;
    }
}
`,
}

const dump = (dataDir: string, snapshotId: string) => {
  const result = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

/** Writes an edit, indexes it and checks the snapshot holds what a clean index of the same tree does. */
async function reindexed(repo: string, dataDir: string, file: string, text: string) {
  fs.writeFileSync(path.join(repo, file), text)
  const result = cli(['--data-dir', dataDir, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(result.status, result.stderr).toBe(0)
  const clean = await indexedDataDir(repo)
  expect(dump(dataDir, clean.snapshotId)).toBe(dump(clean.dataDir, clean.snapshotId))
  return { stdout: result.stdout, whole: /snapshot built whole: (.*)/.exec(result.stdout + result.stderr)?.[1] ?? null }
}

describe('FR8880 FR8882 a C# body edit that moves framework facts in its own file patches the snapshot', () => {
  it('a body edit above endpoints and registrations is patched, and the patch seals what a clean index does', async () => {
    const { repo, dataDir } = await indexedRepo(files)
    // Every endpoint below Get moves down three lines; the workspace facts they are are rewritten with the file's own.
    const grown = await reindexed(repo, dataDir, CONTROLLERS, files[CONTROLLERS]!.replace('public string Get(int id) => "";', 'public string Get(int id)\n    {\n        return "" + id;\n    }'))
    expect(grown.stdout).toContain('reused the facts of')
    expect(grown.whole).toBeNull()
    // Lines above two registrations: both move down.
    const registered = await reindexed(repo, dataDir, REGISTRATION, files[REGISTRATION]!.replace('var count = 1;', 'var count = 1;\n        count += 2;\n        count *= 3;'))
    expect(registered.whole).toBeNull()
  }, 180000)
})

describe('FR8881 a change to a registration, an endpoint, a project reference or a package still seals what a clean index does', () => {
  it('each is built whole or patched to the same snapshot as a clean index', async () => {
    const { repo, dataDir } = await indexedRepo(files)
    // A registration's lifetime is a workspace fact of its own, not a place: the snapshot is built whole. So is an endpoint's route, an input of its project.
    expect((await reindexed(repo, dataDir, REGISTRATION, files[REGISTRATION]!.replace('AddScoped<IPricing', 'AddTransient<IPricing'))).whole).toBe('the workspace facts of csharp changed')
    expect((await reindexed(repo, dataDir, CONTROLLERS, files[CONTROLLERS]!.replace('[HttpGet("{id}")]', '[HttpGet("{id}/full")]'))).whole).not.toBeNull()
    // A project reference removed, then a package added.
    const unreferenced = files[API]!.replace('    <ProjectReference Include="..\\Shop.Clients\\Shop.Clients.csproj" />\n', '')
    expect(unreferenced).not.toBe(files[API])
    expect((await reindexed(repo, dataDir, API, unreferenced)).whole).not.toBeNull()
    expect((await reindexed(repo, dataDir, API, unreferenced.replace('</ItemGroup>', '  <PackageReference Include="Polly" Version="8.4.0" />\n  </ItemGroup>'))).whole).not.toBeNull()
  }, 300000)
})
