// `proofmesh deps suggest | decline | add` (#623): where the dependencies and services an index found keep their source, offered, never cloned by an index.
import { ProofmeshError } from '../core/errors.js'
import { addDep, decline, formatSuggestions, suggestDeps } from '../discover/deps.js'
import { clone } from '../discover/index.js'
import { Catalog } from '../meshstore/catalog.js'
import { runWorkspaceLink } from './workspace-link.js'

const usage = 'usage: proofmesh deps suggest <repository> [--org ORG] [--limit N] [--json] | deps decline <repository> <owner/repo> | deps add <owner/repo> --into <dir> [--from <repository>] [--workspace NAME]'

/** What an index prints after a repository's first snapshot: the top suggestions and how to accept one. Failure here never fails the index. */
export function offerDeps(dataDir: string, repository: string, limit = 3): void {
  try {
    const lines = formatSuggestions(suggestDeps(dataDir, repository), limit)
    if (lines.length) console.log(`dependencies and services outside this workspace, with their source repositories (nothing is cloned unless you accept):\n${lines.join('\n')}`)
  } catch { /* an offer is a courtesy */ }
}

export async function runDeps(dataDir: string, rest: string[], take: (a: string[], f: string) => string | undefined, has: (a: string[], f: string) => boolean, by: string, index: (repositoryId: string) => Promise<number>): Promise<number> {
  const opts = [...rest], org = take(opts, '--org'), limit = take(opts, '--limit'), json = has(opts, '--json'), into = take(opts, '--into'), from = take(opts, '--from'), workspace = take(opts, '--workspace')
  const [verb, a, b] = opts
  if (verb === 'suggest' && a) {
    const d = suggestDeps(dataDir, a, { org })
    if (json) { console.log(JSON.stringify(d, null, 2)); return 0 }
    const lines = formatSuggestions(d, limit ? Number(limit) : 10)
    console.log(lines.length ? lines.join('\n') : `no source repositories to suggest for ${d.anchor.name}${d.declined ? ` (${d.declined} declined)` : ''}`)
    if (!d.org && !lines.length) console.log('services resolve to repositories through .proofmesh/services.yaml, or an org: --org ORG, PROOFMESH_ORG, or the origin remote of the repository')
    return 0
  }
  if (verb === 'decline' && a && b) {
    const catalog = Catalog.open(dataDir)
    try { decline(dataDir, catalog.repository(a).id, b) } finally { catalog.close() }
    console.log(`declined ${b} for ${a}; it will not be suggested again`)
    return 0
  }
  if (verb === 'add' && a && into) return addDep(dataDir, { github: a, into, from, workspace, by, clone, index, link: (catalog, ws) => runWorkspaceLink(catalog, dataDir, ws) })
  throw new ProofmeshError('INVALID_ARGUMENT', usage)
}
