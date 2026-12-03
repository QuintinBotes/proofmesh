import { Component } from '@angular/core'

@Component({
  selector: 'app-order-row',
  standalone: true,
  template: `<span (click)="open()">{{ label() }}</span>`,
})
export class OrderRowComponent {
  order = { id: 0 }
  open() {}
  label() { return String(this.order.id) }
}
