import { circuitBreaker, handleAll, ConsecutiveBreaker } from 'cockatiel'

const breaker = circuitBreaker(handleAll, { halfOpenAfter: 1000, breaker: new ConsecutiveBreaker(5) })

export function getRate(id: string) {
  return breaker.execute(() => fetch(`/rates/${id}`))
}
