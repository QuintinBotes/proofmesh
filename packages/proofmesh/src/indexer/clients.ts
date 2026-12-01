// Declared clients (#622): in-house HTTP and messaging wrappers a repository names in `.proofmesh/clients.yaml`, and any a user registered
// for it with `proofmesh repo clients`. The rules go to the C# and TypeScript adapters in their configuration, so they are part of snapshot
// identity and the adapters make the same facts for a declared site as for a built-in client. Data: reading it runs nothing.
import { parse } from 'yaml'
import { ProofmeshError } from '../core/errors.js'
import { readRootFile } from '../core/root-file.js'
import { check } from '../core/schemas.js'

export type ClientRule = { name: string } & Record<string, unknown>
/** The adapters that read the rules: those that resolve a call to its declaration. */
export const CLIENT_ADAPTERS = ['csharp', 'typescript']
export const CLIENTS_FILE = '.proofmesh/clients.yaml'

/** The rules a clients file declares, validated against schemas/clients/0.1.schema.json. */
export function parseClients(text: string, source: string): ClientRule[] {
  let value: unknown
  try { value = parse(text, { maxAliasCount: 0 }) } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${source}: ${(e as Error).message}`) }
  const problem = check('clients/0.1.schema.json', value)
  if (problem) throw new ProofmeshError('INVALID_ARGUMENT', `${source} is not a clients file 0.1: ${problem}`)
  const rules = (value as { clients: ClientRule[] }).clients, seen = new Set<string>()
  for (const r of rules) {
    if (seen.has(r.name)) throw new ProofmeshError('INVALID_ARGUMENT', `${source}: two clients are named ${r.name}`)
    seen.add(r.name)
    // A capture is a regular expression the adapters compile; one that does not compile is refused here, not in an adapter.
    for (const v of ['service', 'path', 'verb', 'channel']) {
      const capture = (r[v] as { capture?: string } | undefined)?.capture
      try { if (capture !== undefined) new RegExp(capture) } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${source}: the capture of ${r.name} ${v} is not a regular expression: ${(e as Error).message}`) }
    }
  }
  return rules
}

/** The rules that apply to a repository: those registered for it, then those of its own file, which replace a registered rule of the same name. */
export function clientsFor(root: string, repository: string, registered: unknown): ClientRule[] {
  const text = readRootFile(root, CLIENTS_FILE, repository)
  const own = text === undefined ? [] : parseClients(text, `${repository}: ${CLIENTS_FILE}`)
  return [...((registered as ClientRule[] | undefined) ?? []).filter((r) => !own.some((o) => o.name === r.name)), ...own]
}
