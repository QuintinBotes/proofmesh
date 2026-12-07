import fs from 'node:fs'
import path from 'node:path'
import { sha256 } from '../core/hash.js'
import { ProofmeshError } from '../core/errors.js'
import { EXCLUDED_DIRS, discover, type Discovered } from './discovery.js'
import { BUILT_IN_REGISTRY, type AdapterSpec, type Registry } from './languages.js'
import { CENSUS_VERSION, COMPONENT_CENSUS_VERSION } from './census.js'
import { isDoc } from './doc-links.js'
import { envFile, isEnvDefiner } from './env-vars.js'
import { capturedBytes } from './secrets.js'

/** Files excluded for where they sit, under a path git ignores or a default excluded directory, are build output and local state (A21). */
const LOCATION_RULES = new Set<string | null>(['gitignore', ...EXCLUDED_DIRS.map((d) => `**/${d}/**`)])
const isLocationRule = (detail: string | null) => LOCATION_RULES.has(detail) || !!detail?.startsWith('build_output:')

/**
 * The repository part of snapshot identity: every discovered path with its content hash when captured, or its disposition. Files
 * excluded for their location stay in the inventory but not here, so a build writing its output never makes a snapshot stale (A21).
 */
/** A captured file's disposition detail stays out of the hash, except a revoked SCIP grant: the census names it, so the snapshot that does is a different one (A38). */
export const manifestHash = (discovered: Discovered[], hashOf: (p: string) => string | undefined, censusVersion?: string): string => {
  const inputs = discovered.filter(d => !(d.status === 'excluded' && isLocationRule(d.detail)))
  const version = censusVersion ?? (inputs.some(d => d.census?.language === 'Vue' || d.census?.language === 'Svelte') ? COMPONENT_CENSUS_VERSION : CENSUS_VERSION)
  return sha256(`census ${version}\n` + inputs
    // A file flagged generated is a different snapshot from the same file unflagged: a .gitattributes edit changes no captured content (FR299).
    .map((d) => `${d.path}\t${hashOf(d.path) ?? '-'}\t${d.status === 'capture' ? (d.detail?.startsWith('scip_revoked:') ? `capture:${d.detail}` : 'capture') + (d.generated ? ':generated' : '') : `${d.status}:${d.detail}${d.generated ? ':generated' : ''}`}`).join('\n'))
}

/**
 * One adapter per file: the first in registry order that claims its language. A fallback adapter that is not there leaves its files to the
 * syntax tier, and a file whose adapter does not run (no sources for its configuration, or not installed) is unsupported. The indexer and
 * the freshness check both settle this here, so a file no adapter reads is the same in the snapshot and in the tree (#1070).
 */
export function assignRuns(discovered: Discovered[], registry: Registry) {
  const owner = (language: string) => registry.specs.find((s) => s.languages.has(language))
  const syntaxSpec = registry.specs.find((s) => s.id === 'syntax')
  const canFallBack = (spec: AdapterSpec) => !!spec.fallback && !!syntaxSpec?.entry()
  const handedUp = new Set<string>()
  // Per adapter: the files the syntax tier read for it, and why. `unavailable` ones are known now and are part of identity; `failed` ones happen during analysis.
  const handoffs = new Map<string, { files: number; reason: string; kind: 'unavailable' | 'failed' }>()
  for (const d of discovered) {
    const spec = d.status === 'capture' && d.role === 'source' && !d.adapter && d.language ? owner(d.language) : undefined
    if (spec && canFallBack(spec) && !spec.entry()) { d.adapter = 'syntax'; d.detail = spec.unavailable(); handedUp.add(spec.id); handoffs.set(spec.id, { files: (handoffs.get(spec.id)?.files ?? 0) + 1, reason: spec.unavailable(), kind: 'unavailable' }) }
  }
  const runs = registry.specs.map((spec) => ({
    spec,
    sources: discovered.filter((d) => d.status === 'capture' && d.role === 'source' && (d.adapter ? d.adapter === spec.id : owner(d.language!) === spec)),
    // Its configuration files, and any other adapter's sources it reads as configuration.
    configs: discovered.filter((d) => d.status === 'capture' && (d.role === 'config' ? d.language === `${spec.id}-config` : d.role === 'source' && spec.isConfig(path.posix.basename(d.path)))),
  }))
  for (const run of runs) {
    const unavailable = (run.sources.length > 0 || handedUp.has(run.spec.id)) && !run.spec.entry(), own = run.configs.filter((c) => c.role === 'config')
    for (const d of unavailable ? [...run.sources, ...own] : run.sources.length ? [] : own) {
      d.status = 'unsupported'
      d.detail = unavailable ? run.spec.unavailable() : `no_adapter_run:${run.spec.id}`
    }
  }
  return { runs, owner, canFallBack, syntaxSpec, handedUp, handoffs }
}

export type Change = { path: string; change: 'added' | 'modified' | 'deleted' }

/** The working tree as the indexer would capture it now. A file that vanishes while it is read makes the tree unstable. */
export function workingTree(root: string, registry: Registry = BUILT_IN_REGISTRY): { manifest: string; hashes: Map<string, string> } {
  const discovered = discover(root, registry)
  assignRuns(discovered, registry)
  const hashes = new Map<string, string>()
  for (const d of discovered) {
    const env = isEnvDefiner(d)
    if (d.status !== 'capture' && !isDoc(d) && !env) continue
    try {
      // A file that defines environment variables is identified by its names alone, as the snapshot keeps it (FR2263).
      const bytes = fs.readFileSync(path.join(root, d.path)), hash = env ? envFile(d.path, bytes)?.hash : sha256(capturedBytes(d.path, d.language, bytes).bytes)
      if (hash) hashes.set(d.path, hash)
    } catch {
      throw new ProofmeshError('UNSTABLE_WORKTREE', `${d.path} changed while the working tree was read; retry when it is quiet`, { detail: 'file_vanished', path: d.path })
    }
  }
  return { manifest: manifestHash(discovered, (p) => hashes.get(p)), hashes }
}

/** Captured files that differ between a snapshot (path to content hash, null when its content was not kept) and the tree now. */
export function changes(captured: Map<string, string | null>, now: Map<string, string>): Change[] {
  const out: Change[] = []
  for (const [p, hash] of now) {
    if (!captured.has(p)) out.push({ path: p, change: 'added' })
    else if (captured.get(p) !== hash) out.push({ path: p, change: 'modified' })
  }
  for (const p of captured.keys()) if (!now.has(p)) out.push({ path: p, change: 'deleted' })
  return out.sort((a, b) => (a.path < b.path ? -1 : 1))
}

/** Captured files whose content changed between capture and the end of analysis (FR013). */
export function unstable(root: string, captured: Array<{ path: string; hash: string; language?: string | null }>, untouched: (path: string) => boolean = () => false): string[] {
  return captured.filter((c) => {
    if (untouched(c.path)) return false
    try {
      return sha256(capturedBytes(c.path, c.language, fs.readFileSync(path.join(root, c.path))).bytes) !== c.hash
    } catch {
      return true
    }
  }).map((c) => c.path)
}

/**
 * Whether the file at `abs` is still the one `was` described when it was read (#625): the same inode, size, mtime and ctime. Any write moves
 * the ctime, which no tool can set back, so it differs unless the write fell in the same clock tick as the last one before the read: a file
 * changed less than two seconds before `since` (the capture's start, in milliseconds) is never trusted on its status, as git treats a racily clean file.
 */
export function unchangedSince(abs: string, was: fs.BigIntStats | undefined, since: number): boolean {
  if (!was || was.ctimeNs >= BigInt(since - 2000) * 1000000n) return false
  const now = fs.statSync(abs, { bigint: true, throwIfNoEntry: false })
  return !!now && now.ino === was.ino && now.dev === was.dev && now.size === was.size && now.mtimeNs === was.mtimeNs && now.ctimeNs === was.ctimeNs
}
