type Span = { start_byte: number; end_byte: number }

/**
 * The type a Ruby superclass or `include` names: scip-ruby records no implementation relationship, so the statement the syntax tier read
 * (`class Foo < Rack::Protection::Base`, `include Helpers`, a span holding the constant as written) is bound through the index's own occurrences inside it. The
 * constant's last name is the one that carries the type (`Rack#`, `Rack#Protection#` and `Rack#Protection#Base#` all sit in a path), so the last occurrence
 * of a type symbol in the span. `occurrences` are the file's, sorted by start.
 */
export function rubyHeritage(site: Span, occurrences: Array<Span & { symbol: string }>): string | undefined {
  return occurrences.filter((o) => site.start_byte <= o.start_byte && o.end_byte <= site.end_byte && o.symbol.endsWith('#')).at(-1)?.symbol
}
