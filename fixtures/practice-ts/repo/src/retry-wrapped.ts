import pRetry from 'p-retry'

export function load(id: string) {
  return pRetry(() => fetch(`/orders/${id}`), { retries: 3 })
}
