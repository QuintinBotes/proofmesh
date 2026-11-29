export function receipt() {
  return 'recorded'
}
const handlers: Record<string, () => string> = { receive: receipt }
export function dispatch(key: string) {
  return handlers[key]!()
}
export function endpoint(key: string) {
  return dispatch(key)
}
