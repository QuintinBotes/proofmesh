// Bundles the CLI and copies the schemas and the built Observatory next to it.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const dist = path.join(here, 'dist')
fs.rmSync(dist, { recursive: true, force: true })
// The commit and dirty flag `proofmesh --version` reports; absent outside a git checkout (#906).
const git = (...a) => execFileSync('git', ['-C', here, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
let buildInfo
try { buildInfo = JSON.stringify(JSON.stringify({ commit: git('rev-parse', 'HEAD').trim(), dirty: git('status', '--porcelain', '--untracked-files=no').trim() !== '' })) } catch { /* not a checkout */ }
await build({
  entryPoints: [path.join(here, 'src/cli/main.ts')], outfile: path.join(dist, 'cli.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
  external: ['jsonc-parser', 'better-sqlite3', '@proofmesh/adapter-typescript'], logLevel: 'warning',
  define: buildInfo ? { __PROOFMESH_BUILD__: buildInfo } : {},
  banner: { js: "import { createRequire as __pmCreateRequire } from 'node:module'; const require = __pmCreateRequire(import.meta.url);" },
})
// What the launcher runs before it loads the CLI bundle: V8's compile cache for the bundle itself (#625).
await build({ entryPoints: [path.join(here, 'src/cli/compile-cache.ts')], outfile: path.join(dist, 'compile-cache.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning' })
// The SCIP adapter runs as its own process, like every adapter (A24).
await build({ entryPoints: [path.join(here, 'src/scip/adapter.ts')], outfile: path.join(dist, 'scip-adapter.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning' })
// The Galaxy layout on its own, so the Observatory benchmark lays out a synthetic galaxy exactly as the server does (#44).
await build({ entryPoints: [path.join(here, 'src/query/layout.ts')], outfile: path.join(dist, 'layout.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning' })
// The snapshot delta diff, run on a thread beside the seal (FR3036).
await build({ entryPoints: [path.join(here, 'src/meshstore/delta-worker.ts')], outfile: path.join(dist, 'delta-worker.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['better-sqlite3'], logLevel: 'warning' })
// The whole-file checks of snapshot validation, each on its own thread beside the stages after it (#624).
await build({ entryPoints: [path.join(here, 'src/indexer/validate-worker.ts')], outfile: path.join(dist, 'validate-worker.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['better-sqlite3'], logLevel: 'warning' })
fs.cpSync(path.resolve(here, '../../schemas'), path.join(dist, 'schemas'), { recursive: true })
const observatory = path.resolve(here, '../../apps/observatory/dist')
if (fs.existsSync(path.join(observatory, 'index.html'))) fs.cpSync(observatory, path.join(dist, 'observatory'), { recursive: true })
console.log(`built ${path.relative(process.cwd(), dist)}`)
