import fs from 'node:fs'
import { ProofmeshError } from '../core/errors.js'
import { CLIENT_ADAPTERS, parseClients } from '../indexer/clients.js'
import type { Catalog } from '../meshstore/catalog.js'

/**
 * `proofmesh repo clients <repository> [<file.yaml> | --clear]`: registers declared clients for a repository, as its own
 * `.proofmesh/clients.yaml` does. Register one file for every member of a workspace to share it. The file is data, read at the next index.
 */
export function runClients(catalog: Catalog, args: string[]): number {
  const [target, file] = args
  if (!target) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh repo clients <repository> [<file.yaml> | --clear]')
  const repo = catalog.resolveRepository(target)
  if (!file) {
    const current = catalog.adapterConfig(repo.id, CLIENT_ADAPTERS[0]!).clients
    console.log(current ? JSON.stringify({ schema_version: '0.1', clients: current }, null, 2) : `no clients registered for ${repo.name}`)
    return 0
  }
  const rules = file === '--clear' ? undefined : parseClients(fs.readFileSync(file, 'utf8'), file)
  for (const id of CLIENT_ADAPTERS) {
    const { extensions: _installed, clients: _old, ...stored } = catalog.adapterConfig(repo.id, id)
    catalog.setAdapterConfig(repo.id, id, rules ? { ...stored, clients: rules } : stored)
  }
  console.log(rules ? `clients registered for ${repo.name}; the next index applies them` : `clients cleared for ${repo.name}`)
  return 0
}
