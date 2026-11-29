/** Something a payment is drawn from. */
export interface Account {
  id: string
}

export class Ledger {
  consume(amount: number): number {
    return amount
  }
}

export class AuditedLedger extends Ledger implements Account {
  id = "audited"
}

export function rounded(x: number): number {
  return Math.round(x)
}
