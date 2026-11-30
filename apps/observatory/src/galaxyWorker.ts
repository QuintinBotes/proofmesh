// The Galaxy's payloads are parsed here, off the main thread, and each area's names lowered for search; the typed arrays go back by
// transfer, so the page copies none of them (FR1452).
import { parseArea, parseOverview } from './galaxyData'

const scope = self as unknown as { onmessage: (e: MessageEvent<{ id: number; kind: 'overview' | 'area'; buf: ArrayBuffer }>) => void; postMessage: (m: unknown, transfer: Transferable[]) => void }
scope.onmessage = ({ data: { id, kind, buf } }) => {
  try {
    const result = kind === 'overview' ? parseOverview(buf) : parseArea(buf)
    scope.postMessage({ id, result }, [buf, ...(kind === 'area' && (result as ReturnType<typeof parseArea>).lowered ? [(result as ReturnType<typeof parseArea>).lowered!.starts.buffer] : [])])
  } catch (e) { scope.postMessage({ id, error: e instanceof Error ? e.message : String(e) }, []) }
}
