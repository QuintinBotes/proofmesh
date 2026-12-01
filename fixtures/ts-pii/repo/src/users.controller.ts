import { Controller, Get } from '@nestjs/common'
import { UsersService } from './users.service'

@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('contact')
  contact() {
    return this.users.contact(1)
  }

  @Get('label')
  label() {
    return this.users.label(1)
  }

  @Get('plan')
  plan() {
    return this.users.plan(1)
  }
}
