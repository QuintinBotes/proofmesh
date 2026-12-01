// In-house wrappers named like the practices, and none of them.
export function circuitBreaker<T>(call: () => Promise<T>): Promise<T> {
  return call()
}

export function retry<T>(call: () => Promise<T>): Promise<T> {
  return call()
}
