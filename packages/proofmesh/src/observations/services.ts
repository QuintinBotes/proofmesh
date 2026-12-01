// The service resources an OTLP JSON export names (#590): each resource's service.namespace and service.name, with the spans it sent.
import fs from 'node:fs'
import { ProofmeshError } from '../core/errors.js'
import type { Observed } from '../services/identity.js'

type Attr = { key: string; value?: { stringValue?: string } }

/** A resource without a service.name is `unknown_service`, as the OpenTelemetry semantic conventions name it. */
export function telemetryNames(file: string): Observed[] {
  const seen = new Map<string, Observed>()
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(doc?.resourceSpans)) throw Error('no resourceSpans array')
    for (const resource of doc.resourceSpans) {
      const attr = (key: string) => ((resource?.resource?.attributes ?? []) as Attr[]).find((a) => a.key === key)?.value?.stringValue || undefined
      const name = attr('service.name') ?? 'unknown_service', namespace = attr('service.namespace')
      const spans = ((resource?.scopeSpans ?? []) as Array<{ spans?: unknown[] }>).reduce((n, s) => n + (s.spans?.length ?? 0), 0)
      const k = JSON.stringify([namespace ?? null, name])
      const o = seen.get(k) ?? seen.set(k, { ...(namespace ? { namespace } : {}), name, spans: 0 }).get(k)!
      o.spans += spans
    }
  } catch (err) {
    throw new ProofmeshError('INVALID_ARGUMENT', `Cannot read service names from ${file} as OTLP JSON: ${(err as Error).message}`)
  }
  return [...seen.values()].sort((a, b) => `${a.namespace ?? ''}/${a.name}`.localeCompare(`${b.namespace ?? ''}/${b.name}`))
}
