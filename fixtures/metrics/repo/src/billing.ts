export function total(items: number[], discount?: number): number {
  let sum = 0
  for (const item of items) {
    if (item > 0 && item < 1000) {
      sum += item
    } else if (item < 0) {
      throw new Error('negative')
    }
  }
  const keep = (x: number) => x > 0 ? x : 0
  return keep(sum - (discount ?? 0))
}

export class Ledger {
  constructor(private readonly name: string) {}

  label(this: Ledger, code: number): string {
    switch (code) {
      case 1:
        return 'one'
      case 2:
        return 'two'
      default:
        try {
          return String(code)
        } catch {
          return this.name
        }
    }
  }
}
