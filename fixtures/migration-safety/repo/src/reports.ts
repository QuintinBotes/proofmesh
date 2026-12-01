import { DataSource } from 'typeorm'
import { Product } from './product'

export class ReportService {
  constructor(private readonly db: DataSource) {}

  async codes(): Promise<unknown> {
    return this.db.query('SELECT sku, name FROM product')
  }

  async retire(id: number): Promise<void> {
    await this.db.getRepository(Product).update(id, { notes: '' })
  }
}
