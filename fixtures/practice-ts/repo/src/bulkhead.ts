import { bulkhead } from 'cockatiel'

const limit = bulkhead(10)

export function load(id: string) {
  return limit.execute(() => fetch(`/orders/${id}`))
}
