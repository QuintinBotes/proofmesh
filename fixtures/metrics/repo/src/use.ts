import { Ledger, total } from './billing'

export function report(): string {
  return new Ledger('main').label(total([1, 2]))
}
