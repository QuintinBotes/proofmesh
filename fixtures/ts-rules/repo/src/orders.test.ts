import { MAX_ITEMS } from './orders'

export function assertWithinLimit(count: number): void {
  if (count > MAX_ITEMS) throw new Error('over the limit')
}
