import { DataSource } from 'typeorm'
import { Transactional } from 'typeorm-transactional'
import { PrismaClient } from '@prisma/client'
import { Bus } from './bus'

export class OrdersService {
  constructor(private readonly db: DataSource, private readonly prisma: PrismaClient, private readonly bus: Bus) {}

  // A transaction callback: a stock call and, through a helper, a message are made inside; the receipt is made after it.
  async place(id: string): Promise<void> {
    await this.db.transaction(async (manager) => {
      await manager.save({ id })
      await fetch('/api/inventory/reserve', { method: 'POST' })
      await this.announce(id)
    })
    await fetch('/api/mail/receipt', { method: 'POST' })
  }

  // A query runner: the call between startTransaction and commitTransaction is inside, the one after it is not.
  async ship(id: string): Promise<void> {
    const runner = this.db.createQueryRunner()
    await runner.connect()
    await runner.startTransaction()
    await fetch(`/api/shipping/${id}`, { method: 'POST' })
    await runner.commitTransaction()
    await fetch('/api/mail/shipped', { method: 'POST' })
    await runner.release()
  }

  // A decorator makes the whole function transactional.
  @Transactional()
  async refund(id: string): Promise<void> {
    await fetch(`/api/payments/${id}/refund`, { method: 'POST' })
  }

  // Prisma's interactive transaction.
  async audit(id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      void tx
      await fetch('/api/audit', { method: 'POST' })
    })
  }

  // A transaction with nothing external inside it: a boundary, and no call.
  async tidy(): Promise<void> {
    await this.db.transaction(async (manager) => {
      await manager.save({ id: 'tidy' })
    })
  }

  // No transaction: its calls are nobody's business here.
  async notify(id: string): Promise<void> {
    await fetch(`/api/mail/${id}`, { method: 'POST' })
    await this.bus.publish('orders.notified', { id })
  }

  private async announce(id: string): Promise<void> {
    await this.bus.publish('orders.placed', { id })
  }
}
