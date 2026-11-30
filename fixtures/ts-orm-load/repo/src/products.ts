import { DataSource, Repository } from 'typeorm'
import { Product } from './product'

export class ProductService {
  cache = new Map<string, Product[]>()
  constructor(private readonly products: Repository<Product>, private readonly db: DataSource) {}

  async inStockIds(): Promise<number[]> {
    const rows = await this.products.find({ where: { stock: 1 } })
    return rows.map((p) => p.id)
  }

  async names(): Promise<string[]> {
    const rows = await this.products.find({ select: { name: true } })
    return rows.map((p) => p.name)
  }

  async titleOf(id: number): Promise<string> {
    const p = await this.db.getRepository(Product).findOneBy({ id })
    return `${p!.name} ${p!.sku}`
  }

  async prices(): Promise<number[]> {
    const rows = await this.db.manager.find(Product, { select: ['price'] })
    return rows.map((p) => p.price)
  }

  async skus(): Promise<string[]> {
    const rows = await this.products.createQueryBuilder('p').select(['p.sku']).where('p.stock > 0').getMany()
    return rows.map((p) => p.sku)
  }

  async everything(): Promise<string[]> {
    const rows = await this.products.find()
    return rows.map((p) => [p.id, p.name, p.sku, p.description, p.price, p.stock, p.notes].join())
  }

  findAll(): Promise<Product[]> {
    return this.products.find()
  }

  async cached(key: string): Promise<Product[] | undefined> {
    return this.cache.get(key)
  }
}
