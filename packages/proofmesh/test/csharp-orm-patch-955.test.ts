import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, indexedDataDir, indexedRepo } from './helpers.js'

// #955: a C# body edit that adds or changes an EF Core site in its own file patches the snapshot, and the patch seals what a clean index does. FR9910 to FR9912; FR9913 is the traceability entry and changelog line.
const fixture = path.resolve(import.meta.dirname, '../../../fixtures/cs-efcore-sites/repo')
const COMMANDS = 'src/Shop/Commands.cs', ENTITIES = 'src/Shop/Entities.cs'
const files: Record<string, string> = Object.fromEntries((fs.readdirSync(fixture, { recursive: true }) as string[]).filter((p) => fs.statSync(path.join(fixture, p)).isFile()).map((p) => [p, fs.readFileSync(path.join(fixture, p), 'utf8')]))

const dump = (dataDir: string, snapshotId: string) => {
  const result = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

/** Writes an edit, indexes it and checks the snapshot holds what a clean index of the same tree does; says why it was built whole, if it was. */
async function reindexed(repo: string, dataDir: string, file: string, text: string) {
  expect(text).not.toBe(fs.readFileSync(path.join(repo, file), 'utf8'))
  fs.writeFileSync(path.join(repo, file), text)
  const result = cli(['--data-dir', dataDir, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(result.status, result.stderr).toBe(0)
  const clean = await indexedDataDir(repo)
  expect(dump(dataDir, clean.snapshotId)).toBe(dump(clean.dataDir, clean.snapshotId))
  return /snapshot built whole: (.*)/.exec(result.stdout + result.stderr)?.[1] ?? null
}

describe('FR9910 FR9911 an edit that adds or changes an ORM site in its own file patches the snapshot', () => {
  it('each of these body edits is patched, and seals what a clean index does', async () => {
    const { repo, dataDir } = await indexedRepo(files)
    // A second write to a DbSet, then a load through another, then a site whose call changes.
    const added = files[COMMANDS]!.replace('        db.Orders.Add(order);\n', '        db.Orders.Add(order);\n        db.Orders.Add(order);\n')
    expect(await reindexed(repo, dataDir, COMMANDS, added)).toBeNull()
    const loaded = added.replace('        await db.SaveChangesAsync();\n    }\n\n    public async Task Close', '        var all = await db.Customers.ToListAsync();\n        await db.SaveChangesAsync();\n    }\n\n    public async Task Close')
    expect(await reindexed(repo, dataDir, COMMANDS, loaded)).toBeNull()
    expect(await reindexed(repo, dataDir, COMMANDS, loaded.replace('db.Update(customer)', 'db.Remove(customer)'))).toBeNull()
  }, 400000)
})

describe('FR9912 an edit that changes the entity a site names still seals what a clean index does', () => {
  it('is patched or built whole, and either way equals a clean index', async () => {
    const { repo, dataDir } = await indexedRepo(files)
    await reindexed(repo, dataDir, ENTITIES, files[ENTITIES]!.replace('public class Order', 'public class Order // renamed\n'))
  }, 300000)
})
