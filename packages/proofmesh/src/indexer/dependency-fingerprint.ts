import fs from 'node:fs'
import path from 'node:path'
import { sha256 } from '../core/hash.js'

const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json']

const read = (file: string): Buffer | undefined => { try { return fs.readFileSync(file) } catch { return undefined } }

/**
 * What the installed packages are, known without starting an adapter (#31 FR-004): the lockfile's bytes plus the installed
 * package.json version of each direct dependency of the root package.json. When it changes, the index is a full build.
 * shortcut: only the root package.json's dependencies are named (a workspace member's are covered by the lockfile), and an edit
 * inside an installed package that keeps its version is not seen; upgrade if either misses a real install change.
 */
export function dependencyFingerprint(tree: string, installedAt: string = tree): string {
  const lock = LOCKFILES.flatMap((n) => { const b = read(path.join(tree, n)); return b ? [[n, sha256(b)]] : [] })
  let names: string[] = []
  try {
    const pkg = JSON.parse(read(path.join(tree, 'package.json'))?.toString('utf8') ?? '{}') as Record<string, Record<string, string> | undefined>
    names = [...new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((k) => Object.keys(pkg[k] ?? {})))].sort()
  } catch { /* an unreadable manifest names no dependency; its bytes are part of the manifest hash */ }
  const versions = names.map((n) => {
    try { return [n, (JSON.parse(read(path.join(installedAt, 'node_modules', n, 'package.json'))?.toString('utf8') ?? '{}') as { version?: string }).version ?? null] } catch { return [n, null] }
  })
  return sha256(JSON.stringify({ lock, versions }))
}
