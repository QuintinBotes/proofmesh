import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FORMAT_VERSION } from '../meshstore/snapshot.js'
import { LINK_FORMAT_VERSION } from '../links/index.js'
import { BUNDLE_FORMAT_VERSION, SNAPSHOT_EXPORT_VERSION } from '../core/schemas.js'

/** Set by build.mjs from git when dist is built; absent when the source runs unbuilt or from a tarball (#906). */
declare const __PROOFMESH_BUILD__: string | undefined
export const buildInfo = (): { commit: string; dirty: boolean } | null => typeof __PROOFMESH_BUILD__ === 'string' ? JSON.parse(__PROOFMESH_BUILD__) : null

/** One line for `$(proofmesh --version)`: semver build metadata, `0.1.0+abc1234` or `0.1.0+abc1234.dirty`; the bare version when the build has no commit. */
export function versionLine(version: string): string {
  const b = buildInfo()
  return b ? `${version}+${b.commit.slice(0, 7)}${b.dirty ? '.dirty' : ''}` : version
}

/** The longer form, for `proofmesh version`. */
export function versionText(version: string): string {
  const b = buildInfo()
  return [versionLine(version),
    b ? `build: ${b.commit.slice(0, 12)}${b.dirty ? ' (dirty: built with uncommitted changes)' : ''}` : 'build: unknown (not built from a git checkout)',
    `formats written: store ${FORMAT_VERSION}, snapshot export ${SNAPSHOT_EXPORT_VERSION}, link ${LINK_FORMAT_VERSION}, bundle ${BUNDLE_FORMAT_VERSION}`].join('\n')
}

let warned = false
/** In a clone whose dist was built from other source than HEAD now has, say so once on stderr; never fails the command. Only for a person at a terminal (PROOFMESH_STALE_CHECK=1 forces it), so hooks and scripts pay no git calls and see no extra stderr. */
export function warnIfStale(): void {
  const b = buildInfo()
  if (warned || !b || !(process.stderr.isTTY || process.env.PROOFMESH_STALE_CHECK === '1')) return
  warned = true
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  if (!fs.existsSync(path.join(root, '.git')) || !fs.existsSync(path.join(root, 'packages', 'proofmesh', 'build.mjs'))) return
  const git = (...a: string[]) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', timeout: 5000 })
  const head = git('rev-parse', 'HEAD')
  // Exit 1 is "differs"; any other failure (unknown commit, no git) is "cannot tell", which stays silent.
  if (head.status !== 0 || git('diff', '--quiet', b.commit, 'HEAD', '--', 'packages', 'schemas').status !== 1) return
  process.stderr.write(`proofmesh: warning: dist was built from ${b.commit.slice(0, 7)} but this clone is at ${head.stdout.trim().slice(0, 7)} and its source differs; run pnpm build to match (proofmesh version shows the build)\n`)
}
