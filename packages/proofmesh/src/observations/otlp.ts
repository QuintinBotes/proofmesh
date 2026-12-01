import fs from 'node:fs'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'

export type CallInput = { from: string; to: string; count: number; site?: string }
export type Span = {
  traceId: string
  spanId: string
  parentSpanId?: string
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes?: Array<{ key: string; value: { stringValue?: string; intValue?: string | number } }>
}

export function spanName(span: Span): string | undefined {
  const attrs = new Map(span.attributes?.map(({ key, value }) => [key, value.stringValue ?? value.intValue]))
  const file = attrs.get('code.file.path') ?? attrs.get('code.filepath')
  const fn = attrs.get('code.function.name') ?? attrs.get('code.function')
  const line = attrs.get('code.line.number') ?? attrs.get('code.lineno')
  if (file && fn) return `${file}#${fn}`
  if (file && line) return `${file}:${line}`
  const route = attrs.get('http.route')
  if (route) return [attrs.get('http.request.method') ?? attrs.get('http.method'), route].filter(Boolean).join(' ')
}

export function convertOtlp(file: string) {
  const spans = new Map<string, { span: Span; name?: string }>()
  let start: bigint | undefined,
    end: bigint | undefined,
    unnamed = 0,
    unknownParents = 0
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const resource of doc.resourceSpans)
      for (const scope of resource.scopeSpans ?? [])
        for (const span of (scope.spans ?? []) as Span[]) {
          if (!span.traceId || !span.spanId) throw Error('a span is missing its traceId or spanId')
          const id = span.traceId.toLowerCase() + ':' + span.spanId.toLowerCase()
          if (spans.has(id)) continue
          const time = (v: unknown) => {
            if ((typeof v !== 'string' && !Number.isSafeInteger(v)) || !/^\d+$/.test(String(v))) throw Error('invalid span timestamp')
            return BigInt(String(v))
          }
          const a = time(span.startTimeUnixNano),
            b = time(span.endTimeUnixNano)
          if (b < a) throw Error('span ends before its start')
          if (start === undefined || a < start) start = a
          if (end === undefined || b > end) end = b
          const name = spanName(span)
          if (!name) unnamed++
          spans.set(id, { span, name })
        }
    if (start === undefined || end === undefined) throw Error('no span timestamps for the window')
    const pairs = new Map<string, CallInput>()
    for (const { span, name } of spans.values()) {
      if (!span.parentSpanId || /^0+$/.test(span.parentSpanId)) continue
      const parent = spans.get(span.traceId.toLowerCase() + ':' + span.parentSpanId.toLowerCase())
      if (!parent) {
        unknownParents++
        continue
      }
      if (!name || !parent.name) continue
      const key = JSON.stringify([parent.name, name])
      const pair = pairs.get(key)
      if (pair) pair.count++
      else pairs.set(key, { from: parent.name, to: name, count: 1 })
    }
    const isoMillis = (ms: bigint) => new Date(Number(ms)).toISOString()
    return {
      observations: {
        schema_version: '0.4',
        source: path.basename(file),
        window: { from: isoMillis(start / 1000000n), to: isoMillis((end + 999999n) / 1000000n) },
        counts: [],
        calls: [...pairs.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
      },
      unnamed,
      unknownParents,
    }
  } catch (err) {
    throw new ProofmeshError('INVALID_ARGUMENT', `Cannot convert ${file} as OTLP JSON: ${(err as Error).message}`)
  }
}
