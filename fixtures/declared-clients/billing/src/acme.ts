// An invented in-house library: an HTTP wrapper and an eventing wrapper.
export const acmeHttp = {
  send(service: string, verb: string, path: string): Promise<string> { return Promise.resolve('') },
}

export const settings = { get(key: string): string { return key } }

export function Topic(name: string) {
  return (target: Function) => {}
}

export class EventBus {
  publish<T>(message: T): Promise<void> { return Promise.resolve() }
  emit<T>(message: T): Promise<void> { return Promise.resolve() }
  publishTo(topic: string, message: unknown): Promise<void> { return Promise.resolve() }
  subscribe<T>(handler: (message: T) => void): void {}
  subscribeTo(topic: string, handler: (message: unknown) => void): void {}
}
