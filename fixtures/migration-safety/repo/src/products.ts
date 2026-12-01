import { DataSource } from 'typeorm'
import { Product } from './product'

export class ProductService {
  constructor(private readonly db: DataSource) {}

  async titleOf(id: number): Promise<string> {
    const p = await this.db.getRepository(Product).findOneBy({ id })
    return p!.name
  }

  async skus(): Promise<string[]> {
    const rows = await this.db.getRepository(Product).find()
    return rows.map((p) => p.sku)
  }

  async annotated(): Promise<string[]> {
    const rows = await this.db.getRepository(Product).find()
    return rows.map((p) => `${p.name}: ${p.notes}`)
  }

  async clearNotes(id: number): Promise<void> {
    const p = await this.db.getRepository(Product).findOneBy({ id })
    p!.notes = ''
  }
}
