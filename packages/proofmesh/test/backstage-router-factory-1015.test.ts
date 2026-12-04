import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// FR10496 is the traceability entry and changelog line for FR10492 to FR10495.
type Entry = { reason: string; name: string | null }
const endpoints = (dataDir: string) => (tool(dataDir, 'find_entry_points', {}).data.entries as Entry[]).filter((e) => e.reason === 'endpoint').map((e) => e.name).sort()
const PKG = JSON.stringify({ name: 'devtools-backend', dependencies: { express: '^4.18.0' } })
const ROUTER = "import { Router } from 'express'\nexport async function createRouter(): Promise<Router> {\n  const router = Router()\n  router.get('/health', (_req, res) => { res.json({}) })\n  return router\n}\n"
const BACKEND = 'export const createBackendPlugin = (x: any) => x\n'
const plugin = (id: string, mount: string) => `import { createBackendPlugin } from './backend'\nimport { createRouter } from './router'\nexport const p = createBackendPlugin({ ${id}register(env: any) { env.registerInit({ deps: { httpRouter: 1 }, async init({ httpRouter }: any) { ${mount} } }) } })\n`

describe('FR10492 to FR10495 Express routes of a createRouter() factory mounted by httpRouter.use (#1015)', () => {
  it('FR10492 FR10493 a router returned by a factory, also through `const router = await createRouter()`, is followed; the mount is /api/<pluginId>', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': PKG, 'router.ts': ROUTER, 'backend.ts': BACKEND,
      'plugin.ts': plugin("pluginId: 'devtools', ", 'httpRouter.use(await createRouter())'),
      'plugin2.ts': plugin("pluginId: 'other', ", 'const router = await createRouter(); httpRouter.use(router)'),
    })
    expect(endpoints(dataDir)).toEqual(['GET api/devtools/health', 'GET api/other/health'])
  }, 180000)

  it('FR10494 a plugin id that is not a literal leaves the mount unprefixed', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': PKG, 'router.ts': ROUTER, 'backend.ts': BACKEND,
      'plugin.ts': plugin('pluginId: ID, ', 'httpRouter.use(await createRouter())'),
    })
    expect(endpoints(dataDir)).toEqual(['GET health'])
  }, 180000)

  it('FR10495 a factory is followed for a plain Express app too', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': PKG, 'router.ts': ROUTER,
      'main.ts': "import express from 'express'\nimport { createRouter } from './router'\nconst app = express()\napp.use('/v1', await createRouter())\n",
    })
    expect(endpoints(dataDir)).toEqual(['GET v1/health'])
  }, 180000)
})
