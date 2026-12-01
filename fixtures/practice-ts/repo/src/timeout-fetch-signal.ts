export async function load(id: string) {
  const controller = new AbortController()
  return fetch(`/orders/${id}`, { signal: controller.signal })
}
