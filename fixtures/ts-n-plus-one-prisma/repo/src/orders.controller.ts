import { Controller, Get } from '@nestjs/common'
import { OrdersService } from './orders.service'

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  all() {
    return this.orders.list()
  }

  @Get('page')
  firstPage() {
    return this.orders.page()
  }

  @Get('totals')
  totals() {
    return this.orders.totalsByCustomer([1, 2, 3])
  }

  @Get('totals-of')
  totalsOf() {
    return this.orders.totalsOf([1, 2, 3])
  }
}
