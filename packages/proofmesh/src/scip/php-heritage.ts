type Span = { start_byte: number; end_byte: number }

/** The local id of the class or interface whose header (up to five lines back) names the type at `site` after `implements` or `extends`, else undefined. */
export function phpHeir(types: Array<Span & { local_id: string }>, site: Span, text: string): string | undefined {
  const before = Buffer.from(text).subarray(0, site.start_byte).toString('utf8').split('\n').slice(-6).join('\n')
  const header = before.slice(Math.max(before.search(/\b(class|interface)\s+\w+[^{;]*$/), 0))
  if (!/^(?:(?:abstract|final|readonly)\s+)*(class|interface)\s+\w+[^{;]*\b(implements|extends)\b[^{;]*$/.test(header)) return undefined
  return types.filter((d) => d.start_byte <= site.start_byte && site.end_byte <= d.end_byte).sort((a, b) => b.start_byte - a.start_byte)[0]?.local_id
}
