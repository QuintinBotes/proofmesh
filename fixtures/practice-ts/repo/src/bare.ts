export function load(id: string) {
  return fetch(`/orders/${id}`)
}
