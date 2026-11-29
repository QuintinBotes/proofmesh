import { Ledger, type Account } from "./ledger"
import { rounded as round } from "./ledger"

export function pay(ledger: Ledger, x: number, from: Account, to: Account): number {
  const n = ledger.consume(x) + ledger.consume(round(x))
  ;(x as any).settle(from, to)
  return n
}
