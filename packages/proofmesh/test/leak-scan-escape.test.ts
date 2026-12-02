import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error: a plain ES module without types
import { scanFiles } from '../../../release/leak-scan.mjs'
import { tmpDir } from './helpers.js'

// FR8200: a string escape before `@` (a Python decorator in a test string) is not an email address; an address after an escape still is.
describe('FR8200 the leak scan reads a string escape before @ as an escape', () => {
  it('passes `\\n@app.get` and `\\t@x.com`-style escapes, and still catches an address that follows an escape', () => {
    const root = tmpDir('pm-leak-'), file = path.join(root, 'a.ts')
    fs.writeFileSync(file, "const s = 'x\\n@app.get(\"/a\")\\n@app.post(\"/b\")'\nconst t = 'y\\nreal.person@company.io'\n")
    const hits = scanFiles(root, ['a.ts']) as Array<{ what: string; text: string; line: number }>
    expect(hits.filter((h) => h.what === 'email address').map((h) => [h.line, h.text])).toEqual([[2, 'nreal.person@company.io']])
  })
})
