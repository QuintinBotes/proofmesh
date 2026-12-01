import { parse } from 'yaml'
import { ProofmeshError } from '../core/errors.js'
import { readRootFile } from '../core/root-file.js'
import { check } from '../core/schemas.js'
import type { RepositoryRow } from '../meshstore/catalog.js'

// Export redaction (#596): the allowlist of the entities and utopia exports. Names and paths leave only for a listed repository and a listed kind.
export type ExportPolicy = { repositories: string[]; kinds: string[] }
export const EXPORT_FILE = '.proofmesh/export.yaml'
export const ALL_KINDS = ['service', 'area', 'endpoint', 'channel', 'table', 'env_var', 'workload', 'link', 'deployment']

export function loadExportPolicy(repo: RepositoryRow, includeNames: boolean): ExportPolicy {
  const text = readRootFile(repo.root, EXPORT_FILE, repo.name)
  if (includeNames) {
    if (text !== undefined) throw new ProofmeshError('INVALID_ARGUMENT', `--include-names conflicts with ${EXPORT_FILE}: the file decides what leaves; edit it instead`)
    return { repositories: ['*'], kinds: ALL_KINDS }
  }
  if (text === undefined) return { repositories: [], kinds: [] }
  let value: unknown
  try { value = parse(text, { maxAliasCount: 0 }) } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${repo.name}: ${EXPORT_FILE}: ${(e as Error).message}`) }
  const problem = check('export/0.1.schema.json', value)
  if (problem) throw new ProofmeshError('INVALID_ARGUMENT', `${repo.name}: ${EXPORT_FILE} is not an export allowlist 0.1: ${problem}`)
  const v = value as Partial<ExportPolicy>
  return { repositories: v.repositories ?? [], kinds: v.kinds ?? [] }
}

type Repo = { name: string; id: string }
export const named = (p: ExportPolicy, r: Repo) => p.repositories.some((x) => x === '*' || x === r.name || x === r.id)
/** What a repository is called in an export: its name when listed, else its opaque catalog id. */
export const label = (p: ExportPolicy, r: Repo) => (named(p, r) ? r.name : r.id)
export const may = (p: ExportPolicy, r: Repo, kind: string) => named(p, r) && p.kinds.includes(kind)

/** What an export held back: a count per kind, and the repositories whose names it did not give (by id). */
export type Withheld = { kinds: Record<string, number>; repositories: Set<string> }
