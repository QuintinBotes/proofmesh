import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

type Entry = { reason: string; path: string }
const notImported = (dataDir: string) => (tool(dataDir, 'find_entry_points', {}).data.entries as Entry[]).filter((e) => e.reason === 'not_imported').map((e) => e.path)

describe('FR10040 to FR10042 a class named as a class literal is used (#968)', () => {
  it('FR10040 FR10041 FR10042 Java: X.class in an annotation argument and in a call is a use of the file of X; a class nothing names is still listed', async () => {
    const { dataDir } = await indexedRepo({
      'src/main/java/shop/App.java': 'package shop;\n@ImportRuntimeHints(Hints.class)\n@Import(Config.class)\npublic class App { public static void main(String[] a) { SpringApplication.run(App.class, a); register(Plain.class, int.class, String.class); } }\n',
      'src/main/java/shop/Hints.java': 'package shop;\nclass Hints implements RuntimeHintsRegistrar { public void registerHints() {} }\n',
      'src/main/java/shop/Config.java': 'package shop;\nclass Config {}\n',
      'src/main/java/shop/Plain.java': 'package shop;\nclass Plain {}\n',
      'src/main/java/shop/Orphan.java': 'package shop;\nclass Orphan {}\n',
    })
    expect(notImported(dataDir)).toEqual(['src/main/java/shop/App.java', 'src/main/java/shop/Orphan.java'])
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select a.resolution, json_extract(a.detail, '$.name') as name from assertion a where a.type = 'references' and json_extract(a.detail, '$.form') = 'class_literal' order by name").all() as Array<{ resolution: string; name: string }>
      expect(rows.map((r) => [r.name, r.resolution])).toEqual([['App', 'candidate'], ['Config', 'candidate'], ['Hints', 'candidate'], ['Plain', 'candidate'], ['String', 'unresolved']])
    })
  }, 180000)

  it('FR10040 FR10041 FR10042 Kotlin: X::class and X::class.java are uses; a value\'s x::class binds nothing', async () => {
    const { dataDir } = await indexedRepo({
      'src/main/kotlin/shop/App.kt': 'package shop\n@Import(Config::class)\nclass App { fun run(x: Any) { register(Hints::class.java); register(x::class) } }\n',
      'src/main/kotlin/shop/Hints.kt': 'package shop\nclass Hints\n',
      'src/main/kotlin/shop/Config.kt': 'package shop\nclass Config\n',
      'src/main/kotlin/shop/Orphan.kt': 'package shop\nclass Orphan\n',
    })
    expect(notImported(dataDir)).toEqual(['src/main/kotlin/shop/App.kt', 'src/main/kotlin/shop/Orphan.kt'])
  }, 180000)

  it('FR10040 FR10043 the syntax adapter is at least 0.8.5', () => {
    const version = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'syntax', 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(version[0]! * 1e6 + version[1]! * 1e3 + version[2]!).toBeGreaterThanOrEqual(8005)
  })
})
