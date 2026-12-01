import { Column, Entity, PrimaryGeneratedColumn, Repository } from 'typeorm'

@Entity('account')
export class Account {
  @PrimaryGeneratedColumn() id!: number
  @Column() email!: string
  @Column() balance!: number
  label = ''
}

export class AccountService {
  constructor(private readonly accounts: Repository<Account>) {}

  async open(email: string): Promise<void> {
    await this.accounts.save({ email, balance: 0 })
  }

  async note(email: string): Promise<void> {
    await this.accounts.insert({ email })
  }

  async credit(id: number, balance: number): Promise<void> {
    await this.accounts.update({ id }, { balance })
  }

  async rename(id: number, email: string): Promise<void> {
    const account = await this.accounts.findOneBy({ id })
    account!.email = email
    await this.accounts.save(account!)
  }

  async rich(min: number): Promise<unknown> {
    return this.accounts.query('select email, balance from account where balance > $1', [min])
  }

  async anything(sql: string): Promise<unknown> {
    return this.accounts.query(sql)
  }
}
