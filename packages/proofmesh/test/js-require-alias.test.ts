import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

describe('CommonJS require alias', () => {
  it('#493 `const gw = require("./gw")` is used when gw.post() is called, and unused when nothing touches it', async () => {
    const { dataDir } = await indexedRepo({
      'js/gw.js': 'module.exports = { post: async (ctx, path) => ({ path }) };\n',
      'js/act.js': 'const gw = require("./gw");\nconst idle = require("./gw");\nasync function run(ctx) { return await gw.post(ctx, "a/b"); }\nmodule.exports = { run };\n',
    })
    const text = JSON.stringify(tool(dataDir, 'find_unused', { kinds: ['variable'], envelope: 'full' }).data)
    expect(text).toContain('idle')
    expect(text).not.toContain('"gw"')
  }, 120_000)
})
