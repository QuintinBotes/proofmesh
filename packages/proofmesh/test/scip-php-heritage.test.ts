import { describe, expect, it } from 'vitest'
import { phpHeir } from '../src/scip/php-heritage.js'

const text = 'class Route extends Base implements\n  RouteInterface, Other\n{\n  public function f(Thing $t) {}\n}\n'
const types = [{ local_id: 'Route', start_byte: 0, end_byte: text.length }]
const at = (needle: string) => ({ start_byte: text.indexOf(needle), end_byte: text.indexOf(needle) + needle.length })

describe('scip-php heritage (#465)', () => {
  it('reads a type named after extends or implements in a header, across lines, as the class heir', () => {
    for (const n of ['Base', 'RouteInterface', 'Other']) expect(phpHeir(types, at(n), text)).toBe('Route')
  })
  it('does not read a type used in a method as heritage', () => {
    expect(phpHeir(types, at('Thing'), text)).toBeUndefined()
  })
})
