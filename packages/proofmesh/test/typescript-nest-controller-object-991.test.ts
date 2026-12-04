import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

describe('FR10235 FR10236 @Controller({ path, version }) prefixes its routes like @Controller(path)', () => {
  it('FR10235 FR10236 string and array paths, and no path, each give their endpoints', async () => {
    const { dataDir } = await indexedRepo({
      'src/a.controller.ts': "import { Controller, Get, Post } from '@nestjs/common'\n@Controller({ path: '/v2/keys', version: ['2'] })\nexport class A {\n  @Post('/refresh')\n  refresh() {}\n  @Get()\n  list() {}\n}\n",
      'src/b.controller.ts': "import { Controller, Get } from '@nestjs/common'\n@Controller({ path: ['x', 'y'] })\nexport class B {\n  @Get('z')\n  z() {}\n}\n@Controller({ version: '1' })\nexport class C {\n  @Get('c')\n  c() {}\n}\n",
    })
    const names = (tool(dataDir, 'find_symbols', { kinds: ['endpoint'] }).data.symbols as Array<{ qualified_name: string }>).map((s) => s.qualified_name).sort()
    expect(names).toEqual(['GET c', 'GET v2/keys', 'GET x/z', 'GET y/z', 'POST v2/keys/refresh'])
  }, 120000)
})
