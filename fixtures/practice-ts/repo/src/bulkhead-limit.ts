import pLimit from 'p-limit'

const limit = pLimit(5)

export function load(id: string) {
  return limit(() => fetch(`/orders/${id}`))
}
