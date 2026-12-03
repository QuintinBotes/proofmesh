export function loadOrder(id: string) {
  return fetch(`/api/orders/${id}`)
}
