import { Component } from '@angular/core'
import { OrderRowComponent } from './order-row.component'

@Component({ selector: 'app-order-list', standalone: true, imports: [OrderRowComponent], templateUrl: './order-list.component.html' })
export class OrderListComponent {
  orders: Array<{ id: number }> = []
  save() {}
  total() { return 0 }
  trackById(i: number, o: { id: number }) { return o.id }
  unused() {}
}
