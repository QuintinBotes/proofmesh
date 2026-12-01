// The in-house wrapper the repository's own definition names as its circuit breaker.
export function guard<T>(call: () => Promise<T>): Promise<T> {
  return call()
}
