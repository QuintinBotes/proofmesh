import { describe, expect, it } from 'vitest'
import { indexedRepo, rows, withSnapshot } from './helpers.js'

// #1014 (FR10491 is the traceability entry and changelog line): a plugin-defined configuration (`optional`, `testFixturesApi`, ...) is a declared project dependency like `api`.
describe('FR10490 any <name>(project(":x")) call in a dependencies block is a declared project dependency', () => {
  it('FR10490 optional(project(...)), the path: form and a custom configuration each give a resolved depends_on', async () => {
    const { dataDir } = await indexedRepo({
      'settings.gradle': "include ':core', ':a', ':b', ':c'\n",
      'core/build.gradle': '',
      'a/build.gradle': "dependencies {\n  optional(project(':core'))\n}\n",
      'b/build.gradle': "dependencies {\n  testFixturesApi project(path: ':core')\n}\n",
      'c/build.gradle': "dependencies {\n  fooBar(project(':core'))\n}\n",
    })
    withSnapshot(dataDir, (db) => {
      expect(rows(db, 'depends_on').filter((r) => r.from.startsWith(':')).map((r) => [r.from, r.to, r.resolution]).sort()).toEqual([
        [':a', ':core', 'resolved'], [':b', ':core', 'resolved'], [':c', ':core', 'resolved'],
      ])
    })
  }, 240000)
})
