import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLI, cli, tmpDir } from './helpers.js'

// #1167: a file whose imports reach more than 1,000 files (MAX_CLOSURE) is keyed by every outline it reaches. An export appended to a file
// it reaches through a hub re-analysed it although no closure can name the export; now only what some closure could read is in that key.
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, reused: Number(/reused the facts of (\d+) of \d+ files/.exec(r.stdout)?.[1] ?? 0) }
}
// A thousand files dump past spawnSync's default 1 MB buffer.
const dump = (d: string, id: string) => { const r = spawnSync(process.execPath, [CLI, '--data-dir', d, 'debug', 'dump', '--normalized', id], { encoding: 'utf8', maxBuffer: 1 << 30 }); expect(r.status, r.stderr).toBe(0); return r.stdout }
const write = (repo: string, files: Record<string, string>) => { for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) } }

const LEAVES = 1001
// 1,001 leaves behind a hub put hub.ts and every app file past MAX_CLOSURE; leaf 0 reaches util.ts, which barrel.ts re-exports with `export *`.
const repoOf = () => {
  const repo = tmpDir('pm-reach-1167-')
  const leaves = Array.from({ length: LEAVES }, (_, i) => i)
  write(repo, {
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler" }, "include": ["src"] }\n',
    'src/util.ts': 'export function share(): number { return 1 }\n',
    'src/barrel.ts': "export * from './util'\n",
    ...Object.fromEntries(leaves.map((i) => [`src/leaves/l${i}.ts`, i ? `export const l${i} = ${i}\n` : "import { share } from '../util'\nexport const l0 = share()\n"])),
    'src/hub.ts': `${leaves.map((i) => `import { l${i} } from './leaves/l${i}'\n`).join('')}export const all = [${leaves.map((i) => `l${i}`).join(', ')}]\n`,
    'src/app/named.ts': "import { all } from '../hub'\nimport { share } from '../barrel'\nexport const named = all.length + share()\n",
    'src/app/plain.ts': "import { all } from '../hub'\nexport const plain = all.length\n",
    // Imported whole, directly and through the `export *` barrel: these read every export, a new one included.
    'src/app/star.ts': "import { all } from '../hub'\nimport * as u from '../util'\nexport const star = all.length + Object.keys(u).length\n",
    'src/app/ns.ts': "import { all } from '../hub'\nimport * as b from '../barrel'\nexport const viaBarrel = all.length + Object.keys(b).length\n",
    // #1259: a declaration imports the barrel whole; lazy.ts reads it, e.ts names only lazyLabel and does not.
    'src/app/lazy.ts': "import { all } from '../hub'\nexport const loadUtil = () => import('../barrel')\nexport const lazyLabel = String(all.length)\n",
    'src/app/e.ts': "import { all } from '../hub'\nimport { lazyLabel } from './lazy'\nexport const e = all.length + lazyLabel\n",
  })
  return repo
}
const FILES = LEAVES + 10

describe('#1167 an export no closure can name re-analyses no file past MAX_CLOSURE', () => {
  it('FR11440 FR11441 FR11442 FR12101: an appended export re-analyses its own file and the files that import it whole, and seals what a clean index seals (traced with its changelog line, FR11442)', () => {
    const repo = repoOf(), d = fresh(repo)
    expect(index(d, repo).reused).toBe(0)
    const step = (edit: () => void, reused: number) => {
      edit()
      const was = index(d, repo), clean = fresh(repo), cold = index(clean, repo)
      expect(was.reused).toBe(reused)
      expect(was.id).toBe(cold.id)
      expect(dump(d, was.id)).toBe(dump(clean, cold.id))
    }
    // FR11440: util.ts, and star.ts and ns.ts, which import it whole; hub, named and plain reach it but cannot name `probe`. FR12101:
    // lazy.ts, whose loadUtil imports it whole, too; e.ts, which names only lazyLabel, does not.
    step(() => fs.appendFileSync(path.join(repo, 'src/util.ts'), 'export function probe(): number { return 2 }\n'), FILES - 4)
    // FR11441: once another file spells `probe`, every file past MAX_CLOSURE that reaches util.ts reads it: named, hub, plain, star, ns,
    // lazy and e.
    step(() => write(repo, { 'src/app/named.ts': "import { all } from '../hub'\nimport { share, probe } from '../barrel'\nexport const named = all.length + share() + probe()\n" }), FILES - 7)
  }, 600000)
})
