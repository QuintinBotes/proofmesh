import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

describe('FR10240 FR10241 a Prisma client exported from a workspace package links accesses to tables', () => {
  it('FR10240 FR10241 an annotated, an $extends and a generated-client default export each resolve their model accesses', async () => {
    const { dataDir } = await indexedRepo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@acme/prisma': ['packages/prisma/index.ts'], '@acme/other': ['packages/other/index.ts'] }, strict: true } }),
      'packages/prisma/schema.prisma': 'model ApiKey {\n  id Int @id\n}\nmodel Webhook {\n  id Int @id\n}\n',
      'packages/prisma/index.ts': "import { PrismaClient } from './generated/prisma/client'\nconst base = new PrismaClient()\nexport const prisma: PrismaClient = base.$extends({}) as unknown as PrismaClient\nexport default prisma\n",
      'packages/other/index.ts': "import { PrismaClient } from '@prisma/client'\nexport default new PrismaClient().$extends({})\n",
      'apps/create.ts': "import prisma from '@acme/prisma'\nexport async function create() {\n  await prisma.apiKey.create({ data: {} })\n}\n",
      'apps/hook.ts': "import other from '@acme/other'\nexport async function hook() {\n  await other.webhook.findMany()\n}\n",
      'apps/lookalike.ts': "const db = { apiKey: { create() {} } }\nexport function nothing() {\n  db.apiKey.create()\n}\n",
    })
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select s.qualified_name as from_, t.qualified_name as to_ from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'references' and a.resolution = 'resolved' and a.detail like '%prisma_client%' order by 1").all()
      expect(rows).toEqual([{ from_: 'apps/create:create', to_: 'ApiKey' }, { from_: 'apps/hook:hook', to_: 'Webhook' }])
    })
  }, 120000)
})
