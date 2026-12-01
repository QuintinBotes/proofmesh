import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm'
import { Pii } from './pii'

@Entity('users')
export class User {
  @PrimaryGeneratedColumn() id!: number
  @Column() @Pii() displayName!: string
  @Column() email!: string
  @Column() dateOfBirth!: string
  @Column() plan!: string
}
