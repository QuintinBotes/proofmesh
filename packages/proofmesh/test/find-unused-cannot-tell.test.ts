import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedDataDir, tmpDir, tool } from './helpers.js'

// #518: find_unused says possibly_used where the tier cannot see a use, never a deletion candidate.
const FILES: Record<string, string> = {
  'app/services/follow_service.rb': 'class FollowService\n  def call; end\nend\n',
  'app/models/account.rb': 'class Account\n  def follow\n    FollowService.new.call\n  end\nend\n',
}
let d: string
beforeAll(async () => {
  const repo = tmpDir('pm-unused-tell-')
  for (const [file, text] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 120000)

const rows = (input: Record<string, unknown>) => (tool(d, 'find_unused', input).data.symbols as Array<{ name: string; group: string }>).map((r) => [r.name, r.group])

describe('find_unused cannot tell (#518)', () => {
  it('lists a Ruby class as possibly_used, not unused', () => {
    const r = rows({ kinds: ['class'], path_prefix: 'app/' })
    expect(r).toContainEqual(['FollowService', 'possibly_used'])
    expect(r.some(([, g]) => g === 'unused')).toBe(false)
  })
})
