import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedDataDir, tmpDir, withSnapshot } from './helpers.js'

type Files = Record<string, string | object>
/** A repository with no node_modules, written from a map of path to text or JSON. */
function repo(files: Files): string {
  const r = tmpDir('pm-wsimp-')
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r, f)), { recursive: true })
    fs.writeFileSync(path.join(r, f), typeof body === 'string' ? body : JSON.stringify(body))
  }
  return r
}

const ERRORS: Files = {
  'packages/errors/package.json': { name: '@lib/errors', main: 'src/index.ts' },
  'packages/errors/src/index.ts': "export * from './notFoundError'\n",
  'packages/errors/src/notFoundError.ts': 'export class NotFoundError extends Error {}\n',
  'packages/app/package.json': { name: 'app', dependencies: { '@lib/errors': 'workspace:^' } },
  'packages/app/src/b.ts': "import { NotFoundError } from '@lib/errors'\nexport const make = (): Error => new NotFoundError('y')\n",
}
const NPM = { 'package.json': { name: 'root', private: true, workspaces: ['packages/*'] } }

/** What the one `new` call and the one import in packages/app/src/b.ts resolved to. */
async function outcome(r: string) {
  const { dataDir } = await indexedDataDir(r)
  return withSnapshot(dataDir, (db) => {
    const call = db.prepare("select a.resolution, a.reason, t.qualified_name as target, x.module from assertion a left join symbol t on t.id = a.target_id left join external_symbol x on x.id = a.target_id where a.type = 'calls' and a.source_id = (select id from symbol where qualified_name like '%b:make')").get() as { resolution: string; reason: string | null; target: string | null; module: string | null }
    const imp = db.prepare("select a.resolution, a.reason, json_extract(a.detail, '$.basis') as basis from assertion a where a.type = 'imports' and a.source_id = (select id from file where path = 'packages/app/src/b.ts')").get() as { resolution: string; reason: string | null; basis: string | null }
    return { call, imp }
  })
}

describe('#712 FR7704 an import of a workspace member by name resolves from the manifests when the checkout is not installed', () => {
  it('FR7700 reads main of a member listed by the root workspaces and notes the manifest as the basis', async () => {
    const { call, imp } = await outcome(repo({ ...NPM, ...ERRORS }))
    expect(call).toMatchObject({ resolution: 'resolved', target: 'packages/errors/src/notFoundError:NotFoundError' })
    expect(imp).toEqual({ resolution: 'resolved', reason: null, basis: 'workspace_manifest' })
  }, 120000)

  it('FR7701 reads exports with a subpath pattern, and the pnpm-workspace.yaml globs', async () => {
    const r = repo({
      'package.json': { name: 'root', private: true },
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - '!packages/skip'\n",
      'packages/errors/package.json': { name: '@lib/errors', exports: { './*': './exports/*.ts' } },
      'packages/errors/exports/errors.ts': "export * from '../src/notFoundError'\n",
      'packages/errors/src/notFoundError.ts': 'export class NotFoundError extends Error {}\n',
      'packages/app/package.json': { name: 'app' },
      'packages/app/src/b.ts': "import { NotFoundError } from '@lib/errors/errors'\nexport const make = (): Error => new NotFoundError('y')\n",
    })
    expect((await outcome(r)).call).toMatchObject({ resolution: 'resolved', target: 'packages/errors/src/notFoundError:NotFoundError' })
  }, 120000)

  it('FR7702 lets an installed package win over the member of the same name', async () => {
    const r = repo({ ...NPM, ...ERRORS, 'node_modules/@lib/errors/package.json': { name: '@lib/errors', version: '9.0.0', types: 'index.d.ts' }, 'node_modules/@lib/errors/index.d.ts': 'export declare class NotFoundError extends Error {}\n' })
    const { call, imp } = await outcome(r)
    expect(call).toMatchObject({ resolution: 'resolved_external', module: '@lib/errors' })
    expect(imp.basis).toBeNull()
  }, 120000)

  it('FR7701 FR7703 leaves a name unresolved when no workspaces glob lists the package, or when its main is a build output that does not exist', async () => {
    const unlisted = await outcome(repo({ 'package.json': { name: 'root', private: true, workspaces: ['apps/*'] }, ...ERRORS }))
    expect(unlisted.call).toMatchObject({ resolution: 'unresolved', reason: 'dependency_missing' })
    const built = await outcome(repo({ ...NPM, ...ERRORS, 'packages/errors/package.json': { name: '@lib/errors', main: 'dist/index.js', types: 'dist/index.d.ts' } }))
    expect(built.call).toMatchObject({ resolution: 'unresolved', reason: 'dependency_missing' })
  }, 120000)

  it('FR7703 follows an exports condition the consumer tsconfig names to the source, where the build output does not exist', async () => {
    const r = repo({
      ...NPM, ...ERRORS,
      'packages/errors/package.json': { name: '@lib/errors', exports: { '.': { source: './src/index.ts', default: './dist/index.js' } } },
      'packages/app/tsconfig.json': { compilerOptions: { module: 'esnext', moduleResolution: 'bundler', customConditions: ['source'] } },
    })
    expect((await outcome(r)).call).toMatchObject({ resolution: 'resolved', target: 'packages/errors/src/notFoundError:NotFoundError' })
  }, 120000)
})
