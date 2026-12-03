import { NgModule } from '@angular/core'
import { BadgeComponent } from './badge.component'
import { LegacyComponent } from './legacy.component'
import { SharedModule } from './shared.module'

@NgModule({ declarations: [LegacyComponent, BadgeComponent], imports: [SharedModule] })
export class LegacyModule {}
