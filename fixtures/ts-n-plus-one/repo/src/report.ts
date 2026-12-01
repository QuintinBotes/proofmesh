import { OrdersService } from './orders.service'

// The loop is here and the query is in `one`: only a trace shows it.
export class OrderReport {
  constructor(private readonly orders: OrdersService) {}

  async build(ids: number[]): Promise<number> {
    let n = 0
    for (const id of ids) if (await this.orders.one(id)) n++
    return n
  }
}
