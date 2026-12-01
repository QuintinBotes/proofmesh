import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

describe('Python registration decorators', () => {
  it('#494 a function an @mcp.tool() decorator registers is an entry point, not unused; an undecorated one still is', async () => {
    const { dataDir } = await indexedRepo({
      'py/server.py': 'from fastmcp import FastMCP\nwidgets_mcp = FastMCP("widgets")\n',
      'py/tools.py': 'from py.server import widgets_mcp\n\n@widgets_mcp.tool()\nasync def list_widgets(owner: str) -> list:\n    return [owner]\n\ndef idle() -> int:\n    return 1\n',
    })
    const unused = JSON.stringify(tool(dataDir, 'find_unused', { kinds: ['function'], envelope: 'full' }).data)
    expect(unused).toContain('idle')
    expect(unused).not.toMatch(/"name":"list_widgets"[^}]*"group":"unused"/)
    expect(JSON.stringify(tool(dataDir, 'find_entry_points', { envelope: 'full' }).data)).toContain('list_widgets')
  }, 120_000)
})
