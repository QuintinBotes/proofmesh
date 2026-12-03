import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/** The schemas directory: next to the bundle when packaged, at the repository root during development. */
export function schemasDir(): string {
  const candidates = [path.join(here, 'schemas'), path.join(here, '..', 'schemas'), path.resolve(here, '..', '..', '..', '..', 'schemas')]
  const found = candidates.find((c) => fs.existsSync(path.join(c, 'envelope.schema.json')))
  if (!found) throw new Error(`schemas directory not found near ${here}`)
  return found
}

export function observatoryDir(): string | undefined {
  const candidates = [path.join(here, 'observatory'), path.resolve(here, '..', '..', '..', '..', 'apps', 'observatory', 'dist')]
  return candidates.find((c) => fs.existsSync(path.join(c, 'index.html')))
}

export const resolveDataDir = (flag?: string): string =>
  path.resolve(flag ?? process.env.PROOFMESH_DATA_DIR ?? path.join(os.homedir(), '.proofmesh'))

/** The directory for V8's compile cache, or undefined for none: PROOFMESH_COMPILE_CACHE names it (empty or `off` turns it off); otherwise the user's cache directory, keyed by Node and Proofmesh versions. A directory that cannot be created or written means no cache (#848). */
export function compileCacheDir(version: string): string | undefined {
  const set = process.env.PROOFMESH_COMPILE_CACHE
  if (set !== undefined && (set === '' || set.toLowerCase() === 'off')) return undefined
  const home = os.homedir()
  const dir = set !== undefined ? path.resolve(set)
    : path.join(process.platform === 'win32' ? process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
      : process.platform === 'darwin' ? path.join(home, 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'proofmesh', `compile-cache-${process.version}-${version}`)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.accessSync(dir, fs.constants.W_OK)
    return dir
  } catch { return undefined }
}
