import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { redactValues } from '../src/indexer/env-vars.js'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

// #732: the redaction blanked a quoted Compose item's closing quote, so the file no longer parsed.
describe('FR7900 a quoted item of a Compose environment list keeps its quotes when its value is blanked', () => {
  const redact = (text: string) => redactValues('docker-compose.yaml', Buffer.from(text)).toString('utf8')
  it('blanks the value alone, byte for byte, in every way of writing the item', () => {
    for (const [item, want] of [['- "a=secret"', '- "a       "'], ["- 'a=secret'", "- 'a       '"], ['- a=secret', '- a       '], ['["a=secret", "b=x"]', '["a       ", "b  "]'], ['- "a=sécret"', '- "a        "']] as const) {
      const head = 'services:\n  web:\n    environment:\n      '
      expect(redact(`${head}${item}\n`)).toBe(`${head}${want}\n`)
    }
  })
  it('the file indexes, with its service and the variable name and no value', async () => {
    const { dataDir } = await indexedRepo({ 'docker-compose.yaml': 'services:\n  web:\n    image: app\n    environment:\n      - "API_KEY=topsecret"\n      - \'MODE=x\'\n    ports:\n      - "80:80"\n' })
    expect(withSnapshot(dataDir, (db) => db.prepare("select disposition from file where path = 'docker-compose.yaml'").get())).toEqual({ disposition: 'indexed' })
    const env = JSON.stringify(tool(dataDir, 'find_symbols', { text: 'web', envelope: 'compact' }).data)
    expect(env).toContain('API_KEY')
    expect(env).not.toContain('topsecret')
    const stored = fs.readdirSync(path.join(dataDir, 'objects'), { recursive: true }) as string[]
    for (const f of stored) { const p = path.join(dataDir, 'objects', f); if (fs.statSync(p).isFile()) expect(fs.readFileSync(p).includes('topsecret')).toBe(false) }
  }, 120000)
})
