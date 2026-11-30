// Runs one snapshot diff on its own thread (see startCompaction in delta.ts); the answer is the delta, or null when none is worth keeping.
import fs from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { diffFiles } from './delta.js'

const { baseId, headId, baseFile, headFiles, only } = workerData as { baseId: string; headId: string; baseFile: string; headFiles: string[]; only?: Record<string, string> }
let delta = null
for (const head of headFiles) {
  try { if (fs.existsSync(head)) { delta = diffFiles(baseId, headId, baseFile, head, only); break } } catch { /* renamed under us: the next path */ }
}
parentPort!.postMessage(delta)
