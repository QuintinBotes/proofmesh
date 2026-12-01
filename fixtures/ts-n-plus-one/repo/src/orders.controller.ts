import { Controller, Get } from '@nestjs/common'
import { OrdersService } from './orders.service'
import { OrderReport } from './report'

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService, private readonly report: OrderReport) {}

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

  @Get('report')
  built() {
    return this.report.build([1, 2, 3])
  }
}
