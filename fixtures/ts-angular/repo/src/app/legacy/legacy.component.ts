import { Component } from '@angular/core'

@Component({ selector: 'app-legacy', templateUrl: './legacy.component.html' })
export class LegacyComponent {
  rows: Array<{ id: number }> = []
  refresh() {}
  show() { return true }
}
