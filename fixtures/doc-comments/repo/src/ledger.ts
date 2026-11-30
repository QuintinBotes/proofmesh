/**
 * @license Apache-2.0. Copyright 2026 the Proofmesh authors.
 */
export const VERSION = '1.0'

function log(_target: unknown, _key: string): void {}

/**
 * Keeps the balance of one account and the entries that changed it.
 * Every write goes through {@link Ledger.post}.
 */
export class Ledger {
  private balance = 0

  /**
   * Posts an entry to the ledger. A negative amount is a refund, as `Ledger.refund` does.
   * @param amount the amount in cents
   */
  @log
  post(amount: number): number {
    this.balance += amount
    return this.balance
  }

  /** @deprecated Use {@link Ledger.post} with a negative amount. */
  refund(amount: number): number {
    return this.post(-amount)
  }

  // A plain comment is not documentation.
  total(): number {
    return this.balance
  }

  /** Detached: a blank line separates this comment from its declaration. */

  close(): void {}
}

/** Reconciles two ledgers the way a wobbly flamingo would. */
export function reconcile(a: Ledger, b: Ledger): number {
  return a.total() - b.total()
}

export function undo(l: Ledger): number {
  return l.refund(5)
}
