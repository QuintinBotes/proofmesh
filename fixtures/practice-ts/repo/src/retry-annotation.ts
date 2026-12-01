import { Retryable } from 'typescript-retry'

export class Orders {
  @Retryable({ maxAttempts: 3 })
  async load(id: string) {
    return fetch(`/orders/${id}`)
  }
}
