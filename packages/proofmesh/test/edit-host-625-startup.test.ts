import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { checkAdapterMessage, warmAdapterSchemas } from '../src/core/schemas.js'
import { BUILT_IN } from '../src/indexer/languages.js'
import { excludeGeneratedSql } from '../src/query/generated-policy.js'
import { hubsOf } from '../src/query/summary.js'
import { cli, indexedDataDir, tmpDir, withSnapshot } from './helpers.js'

// FR10180 to FR10184 (#625): the host's share of a one-edit index that is start-up and repeated work; FR10184 is the entries in policy/traceability.json and the CHANGELOG line.
describe('#625 one-edit index: start-up and repeated work', () => {
  it('FR10180: warming the adapter validators changes no answer: a valid message passes, an invalid one is named, an unknown field is removed', () => {
    const log = 'adapter-protocol/log.notification.schema.json'
    const answers = () => [checkAdapterMessage(log, { level: 'info', message: 'x' }), checkAdapterMessage(log, { level: 'loud', message: 'x' }), checkAdapterMessage(log, {})]
    const before = answers()
    warmAdapterSchemas()
    warmAdapterSchemas()
    expect(answers()).toEqual(before)
    expect(before[0]).toBeUndefined()
    expect(before[1]).toBeDefined()
    const extra: Record<string, unknown> = { level: 'info', message: 'x', from_a_newer_minor: 1 }
    expect(checkAdapterMessage(log, extra)).toBeUndefined()
    expect(extra.from_a_newer_minor).toBeUndefined()
  })

  it('FR10181: an adapter\'s entry file is looked up once and is the file the package resolves to', () => {
    const require = createRequire(import.meta.url)
    for (const [id, name] of [['typescript', '@proofmesh/adapter-typescript'], ['build', '@proofmesh/adapter-syntax/build'], ['syntax', '@proofmesh/adapter-syntax']] as const) {
      const spec = BUILT_IN.find((s) => s.id === id)!
      expect(spec.entry()).toBe(require.resolve(name))
      expect(spec.entry()).toBe(spec.entry())
    }
  })

  it('FR10182: the launcher fills the compile cache before it loads the bundle, and keeps none when it is off', () => {
    const root = tmpDir(), cache = path.join(root, 'cache'), off = path.join(root, 'off')
    expect(cli(['--version'], { PROOFMESH_COMPILE_CACHE: cache, NODE_COMPILE_CACHE: '' }).status).toBe(0)
    expect(cli(['--version'], { PROOFMESH_COMPILE_CACHE: 'off', NODE_COMPILE_CACHE: '' }).status).toBe(0)
    expect(fs.readdirSync(cache, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length).toBeGreaterThan(0)
    expect(fs.existsSync(off)).toBe(false)
  })

  it('FR10185: a launcher whose build has no compile-cache module still runs the CLI', () => {
    const pkg = tmpDir()
    fs.mkdirSync(path.join(pkg, 'bin')); fs.mkdirSync(path.join(pkg, 'dist'))
    fs.copyFileSync(path.join(import.meta.dirname, '..', 'bin', 'proofmesh.mjs'), path.join(pkg, 'bin', 'proofmesh.mjs'))
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ type: 'module', version: '9.9.9' }))
    fs.writeFileSync(path.join(pkg, 'dist', 'cli.mjs'), "export async function main(args) { console.log('ran ' + args.join(' ')); return 0 }")
    const r = spawnSync(process.execPath, [path.join(pkg, 'bin', 'proofmesh.mjs'), 'repo', 'list'], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('ran repo list\n')
  })

  it('FR10183: the hubs of a snapshot are the rows the per-edge join gave: same targets, counts and order, with generated files left out or in', async () => {
    const { dataDir } = await indexedDataDir()
    withSnapshot(dataDir, (db) => {
      for (const includeGenerated of [false, true]) {
        const reference = db.prepare(`select e.dst as id, s.kind, s.name, s.qualified_name, f.path, count(*) as inbound from edge e
          join symbol s on s.id = e.dst join file f on f.id = s.file_id where e.resolution = 'resolved' and e.type <> 'mentions'${includeGenerated ? '' : ` and ${excludeGeneratedSql()}`}
          group by e.dst order by inbound desc, s.qualified_name, f.path, s.start_byte, e.dst limit 12`).all()
        expect(reference.length).toBeGreaterThan(0)
        expect(hubsOf(db, includeGenerated)).toEqual(reference)
      }
    })
  })
})
