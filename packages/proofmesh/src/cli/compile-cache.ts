import { enableCompileCache } from 'node:module'
import { compileCacheDir } from '../core/paths.js'

/**
 * Keeps what V8 compiled of the CLI's own bundle in the user's cache directory (#848), from the first process on: `bin/proofmesh.mjs` calls this before it loads the bundle,
 * so the outer process of an index, which only starts the host, also skips compiling three megabytes of JavaScript (#625). A directory already named by NODE_COMPILE_CACHE stands.
 */
export function startCompileCache(version: string): void {
  if (process.env.NODE_COMPILE_CACHE) return
  const dir = compileCacheDir(version)
  if (dir) try { enableCompileCache(dir) } catch { /* no cache: the bundle is compiled as before */ }
}
