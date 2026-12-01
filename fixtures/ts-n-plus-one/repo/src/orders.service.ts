import { Repository } from 'typeorm'
import { Order } from './order'

export class OrdersService {
  constructor(private readonly orders: Repository<Order>) {}

  // A query per customer, inside a loop: N+1.
  async totalsByCustomer(customerIds: number[]): Promise<number[]> {
    const totals: number[] = []
    for (const customerId of customerIds) {
      const rows = await this.orders.findBy({ customerId })
      totals.push(rows.reduce((sum, o) => sum + o.total, 0))
    }
    return totals
  }

  // A query per id, inside an iteration callback: N+1.
  async totalsOf(ids: number[]): Promise<Array<number | undefined>> {
    const rows = await Promise.all(ids.map((id) => this.orders.findOneBy({ id })))
    return rows.map((o) => o?.total)
  }

  // Every row of the table, no take: unbounded.
  list(): Promise<Order[]> {
    return this.orders.find()
  }

  // The same find with a take is bounded, and a find outside a loop is not N+1.
  page(): Promise<Order[]> {
    return this.orders.find({ take: 20 })
  }

  // A loop and an unbounded find, but nothing an endpoint calls reaches it.
  async nightlyAudit(customerIds: number[]): Promise<number> {
    let n = 0
    for (const customerId of customerIds) n += (await this.orders.findBy({ customerId })).length
    return n
  }

  // The query a caller's loop issues one id at a time: nothing here shows the loop.
  one(id: number): Promise<Order | null> {
    return this.orders.findOneBy({ id })
  }
}
