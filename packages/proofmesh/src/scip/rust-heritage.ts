type Span = { start_byte: number; end_byte: number }

/**
 * The type an `impl Trait for Type` header implements the trait for, when the occurrence at `site` is that trait: rust-analyzer records no
 * implementation relationship, so the header is read as one. `occurrences` are the file's, sorted by start; the type is the first type symbol
 * after `for` (`&'a IndexMap<K, V>` and `super::IndexMap<K, V>` both lead to IndexMap#). Undefined for a name that is not the trait of an impl header.
 */
export function rustHeir(text: string, site: Span, occurrences: Array<Span & { symbol: string }>): string | undefined {
  const bytes = Buffer.from(text)
  const head = /\bimpl\b[^;{}]*$/.exec(bytes.subarray(Math.max(0, site.start_byte - 400), site.start_byte).toString('utf8'))?.[0]
  if (head === undefined || /\bfor\b/.test(head)) return undefined
  const after = bytes.subarray(site.end_byte, site.end_byte + 400).toString('utf8'), keyword = /^[^;{]*?\bfor\b/.exec(after)?.[0]
  if (!keyword) return undefined
  const from = site.end_byte + Buffer.byteLength(keyword)
  return occurrences.find((o) => o.start_byte >= from && o.symbol.endsWith('#'))?.symbol
}
