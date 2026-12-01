export function load(id: string) {
  return fetch(`/orders/${id}`, { signal: AbortSignal.timeout(5000) })
}
