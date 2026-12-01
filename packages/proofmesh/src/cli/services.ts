// `proofmesh services check <workspace | repository> [<otlp.json>...] [--json]` (#590): verifies the declared service identity map and
// reports the telemetry names in OTLP exports that it cannot map. Nothing is merged by similarity; unmatched names are listed for review.
import { ProofmeshError } from '../core/errors.js'
import type { Catalog } from '../meshstore/catalog.js'
import { telemetryNames } from '../observations/services.js'
import { loadServiceMap, mapTelemetry, verifyMap, type Observed } from '../services/identity.js'

const label = (o: Observed) => `${o.namespace ? `${o.namespace}/` : ''}${o.name} (${o.spans} spans)`

/** Exits 1 when the declarations have a problem or a telemetry name is claimed by two services; unmapped names are for review and do not fail it. */
export function runServices(catalog: Catalog, opts: string[], json: boolean): number {
  const [verb, scope, ...files] = opts
  if (verb !== 'check' || !scope) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh services check <workspace | repository> [<otlp.json>...] [--json]')
  const ws = catalog.workspaces().find((w) => w.name === scope)
  const repos = ws ? ws.members.map((id) => catalog.repository(id)) : [catalog.repository(scope)]
  const map = loadServiceMap(catalog, repos), findings = verifyMap(map, repos)
  const telemetry = files.map((file) => ({ file, ...mapTelemetry(map, telemetryNames(file)) }))
  const failed = findings.length > 0 || telemetry.some((t) => t.clashes.length > 0)
  if (json) { console.log(JSON.stringify({ services: map.services.length, digest: map.digest, findings, telemetry }, null, 2)); return failed ? 1 : 0 }
  console.log(`${map.services.length} services declared across ${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'}${map.services.length ? `, map ${map.digest.slice(0, 12)}` : ' (add .proofmesh/services.yaml to a repository)'}`)
  for (const f of findings) console.log(`  ${f.kind}: ${f.detail} [${f.services.join(', ')}]`)
  for (const t of telemetry) {
    console.log(`${t.file}: ${t.mapped.length} mapped, ${t.unmapped.length} unmapped, ${t.unknown_service.length} unknown_service, ${t.clashes.length} clashes`)
    for (const m of t.mapped) console.log(`  ${label(m)} -> ${m.service} (${m.repository})`)
    for (const u of t.unknown_service) console.log(`  unknown_service: ${label(u)}: the emitter set no service.name`)
    for (const c of t.clashes) console.log(`  clash: ${label(c)} is declared by ${c.services.join(', ')}`)
    for (const u of t.unmapped) console.log(`  unmapped: ${label(u)}: for review, declare it in a services.yaml`)
  }
  return failed ? 1 : 0
}
