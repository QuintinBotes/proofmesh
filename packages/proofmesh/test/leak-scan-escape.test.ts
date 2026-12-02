import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error: a plain ES module without types
import { scanFiles } from '../../../release/leak-scan.mjs'
import { tmpDir } from './helpers.js'

// FR8200: a string escape before `@` (a Python decorator in a test string) is not an email address; an address after an escape still is.
describe('FR8200 the leak scan reads a string escape before @ as an escape', () => {
  it('passes `\\n@app.get`-style escapes and reserved test hosts, and still catches an address after an escape and a real host', () => {
    const root = tmpDir('pm-leak-'), file = path.join(root, 'a.ts')
    // The planted address is assembled here, so this file itself carries none.
    fs.writeFileSync(file, `const s = 'x\\n@app.get("/a")\\n@app.post("/b")'\nconst t = 'y\\n${'real.person'}@${'company'}.io'\nfetch('http://billapi.test/x'); fetch('http://api.example/x'); fetch('http://${'real-host'}.io/x')\n`)
    const hits = scanFiles(root, ['a.ts']) as Array<{ what: string; text: string; line: number }>
    expect(hits.map((h) => [h.what, h.line, h.text])).toEqual([['email address', 2, ['nreal.person', 'company.io'].join('@')], ['host not on the allow list', 3, ['real-host', 'io'].join('.')]])
  })
})
