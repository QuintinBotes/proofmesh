import { Repository } from 'typeorm'
import { User } from './user'

export class UsersService {
  constructor(private readonly users: Repository<User>) {}

  async contact(id: number): Promise<string | undefined> {
    const user = await this.users.findOneBy({ id })
    return user?.email
  }

  async label(id: number): Promise<string | undefined> {
    const user = await this.users.findOneBy({ id })
    return user?.displayName
  }

  async plan(id: number): Promise<string | undefined> {
    const user = await this.users.findOneBy({ id })
    return user?.plan
  }
}
