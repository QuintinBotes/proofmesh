import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

export class OrdersService {
  // A query per customer, inside a loop: N+1.
  async totalsByCustomer(customerIds: number[]): Promise<number[]> {
    const totals: number[] = []
    for (const customerId of customerIds) {
      const rows = await prisma.order.findMany({ where: { customerId }, take: 100 })
      totals.push(rows.length)
    }
    return totals
  }

  // A query per id, inside an iteration callback: N+1.
  async totalsOf(ids: number[]) {
    return Promise.all(ids.map((id) => prisma.order.findUnique({ where: { id } })))
  }

  // Every row of the table, no take: unbounded.
  list() {
    return prisma.order.findMany()
  }

  // The same find with a take is bounded, and a find outside a loop is not N+1.
  page() {
    return prisma.order.findMany({ take: 20 })
  }

  // A loop and an unbounded find, but nothing an endpoint calls reaches it.
  async nightlyAudit(customerIds: number[]): Promise<number> {
    let n = 0
    for (const customerId of customerIds) n += (await prisma.order.findMany({ where: { customerId } })).length
    return n
  }
}
