import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm'

@Entity('product')
export class Product {
  @PrimaryGeneratedColumn() id!: number
  @Column() name!: string
  @Column() sku!: string
  @Column() notes!: string
  @Column() price!: number
  @Column() stock!: number
}
