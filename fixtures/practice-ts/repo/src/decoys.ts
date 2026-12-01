// Named like the practices, and none of them: no library is behind these names.
import { circuitBreaker, retry } from './wrappers'

export function namedLikeABreaker(id: string) {
  return circuitBreaker(() => fetch(`/orders/${id}`))
}

export function namedLikeARetry(id: string) {
  return retry(() => fetch(`/invoices/${id}`))
}

export async function retryLoopWithNoLibrary(id: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetch(`/shipments/${id}`)
    } catch {
      // try again
    }
  }
  throw new Error('gave up')
}
