import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { sha256, sha256File } from '../core/hash.js'
import { log } from '../core/log.js'
import { adapterEnv, launcher, type WarmConnection } from './adapter-host.js'

/**
 * Warm adapters (#625; the C# adapter since #1164). With PROOFMESH_WARM=1 (`proofmesh index --warm`, which the plugin's re-index hook runs), an adapter that can serve
 * (AdapterSpec.warm) is started once per repository and data directory as a process of its own that outlives the index, listening on a
 * socket in `/tmp/proofmesh-<uid>` (a socket path must be short); each later index connects to it instead of starting the adapter. The process keeps what it parsed and bound,
 * so an index parses only what changed; its answers are those of a cold process. Without the variable, or on any doubt (no socket, a
 * process that does not answer, fails or dies), the adapter starts cold as before.
 */
export const warmWanted = (): boolean => process.env.PROOFMESH_WARM === '1'

/** How long a new warm process has to start listening. */
const START_MS = 10_000

const connect = (at: string): Promise<net.Socket | undefined> => new Promise((resolve) => {
  const s = net.createConnection(at)
  s.once('connect', () => { s.removeAllListeners('error'); resolve(s) })
  s.once('error', () => { s.destroy(); resolve(undefined) })
})

/**
 * What a warm process was started with beside its entry file: TypeScript is loaded from beside the adapter, not bundled; a .NET adapter
 * loads Roslyn from beside itself (its .deps.json names the versions) and runs on the newest installed runtime of its version (#1164).
 */
function besideEntry(entry: string): unknown {
  if (entry.endsWith('.dll')) {
    try {
      const dotnet = process.env.DOTNET_ROOT ?? (process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d, 'dotnet')).filter((f) => fs.existsSync(f)).map((f) => path.dirname(fs.realpathSync(f)))[0]
      const runtimes = dotnet ? fs.readdirSync(path.join(dotnet, 'shared', 'Microsoft.NETCore.App')).sort() : []
      return [sha256File(entry.replace(/\.dll$/, '.deps.json')), dotnet, runtimes]
    } catch { return null }
  }
  try { const f = createRequire(entry).resolve('typescript'); const s = fs.statSync(f); return [f, s.size, s.mtimeMs, s.ino] } catch { return null }
}

/**
 * A connection to the warm process of `entry` for this repository, started now if none runs; undefined to start the adapter cold. A process is
 * reused only by an index that would start the same one: the same entry file and its hash, Node, flags, environment and budget. Another
 * build's process for the repository is asked to leave.
 */
export async function warmAdapter(dataDir: string, repoId: string, adapterId: string, entry: string, budgetMb: number | undefined): Promise<WarmConnection | undefined> {
  if (process.platform === 'win32' || !/\.([cm]?js|dll)$/.test(entry)) return undefined
  try {
    // Only this user may reach the sockets: a warm process reads the repository for whoever connects.
    const dir = `/tmp/proofmesh-${process.getuid?.()}`
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077) return undefined
    const [command, launch] = launcher(entry, budgetMb)
    const args = entry.endsWith('.dll') ? launch : [...launch.slice(0, -1), '--expose-gc', ...launch.slice(-1)]
    // The resident size a warm process may keep after an index (#1192): PROOFMESH_WARM_MAX_MB, else the adapter's own memory budget (half of
    // this machine's memory, 8 to 32 GB, or its setting), which an index already lets it reach; a fixed 4 GB sent a large solution's adapter away every time.
    const env = { ...adapterEnv(budgetMb), ...(process.env.PROOFMESH_WARM_IDLE_MS ? { PROOFMESH_WARM_IDLE_MS: process.env.PROOFMESH_WARM_IDLE_MS } : {}), ...(process.env.PROOFMESH_WARM_MAX_MB || budgetMb ? { PROOFMESH_WARM_MAX_MB: process.env.PROOFMESH_WARM_MAX_MB || String(budgetMb) } : {}) }
    // Each adapter of a repository has its own: a C# one never asks the TypeScript one to leave (#1164).
    const repoKey = sha256(JSON.stringify([fs.realpathSync(dataDir), repoId, adapterId])).slice(0, 16)
    const socket = path.join(dir, `${repoKey}-${sha256(JSON.stringify([command, args, env, sha256File(entry), besideEntry(entry)])).slice(0, 16)}.sock`)
    let conn = fs.existsSync(socket) ? await connect(socket) : undefined
    if (!conn) {
      // A process that left for its resident cap wrote why beside its socket: said at info level, since this index loads the adapter from nothing.
      const left = `${socket}.left`
      if (fs.existsSync(left)) {
        try { log('info', 'warm adapter left after the last index, over its resident cap; this index starts it again and loads cold', { adapter: adapterId, ...JSON.parse(fs.readFileSync(left, 'utf8')) }) } catch { /* unreadable */ }
        fs.rmSync(left, { force: true })
      }
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith(`${repoKey}-`) || !f.endsWith('.sock') || path.join(dir, f) === socket) continue
        const other = await connect(path.join(dir, f))
        if (other) other.end(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'exit', params: {} })}\n`)
        else for (const gone of [f, `${f}.left`]) fs.rmSync(path.join(dir, gone), { force: true })
      }
      fs.rmSync(socket, { force: true })
      const child = spawn(command, [...args, '--serve', socket], { detached: true, stdio: 'ignore', env })
      child.unref()
      if (!child.pid) return undefined
      fs.writeFileSync(`${socket}.pid`, String(child.pid))
      const until = Date.now() + START_MS
      while (!conn && Date.now() < until && child.exitCode === null) {
        await new Promise((r) => setTimeout(r, 10))
        if (fs.existsSync(socket)) conn = await connect(socket)
      }
      if (!conn) { try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ } return undefined }
      log('debug', 'warm adapter started', { entry, pid: child.pid })
    } else log('debug', 'warm adapter connected', { entry })
    let pid = NaN
    try { pid = Number(fs.readFileSync(`${socket}.pid`, 'utf8')) } catch { /* not known */ }
    // Without its process id it could not be measured against the budget or stopped: the adapter starts cold.
    if (!(pid > 0)) { conn.destroy(); return undefined }
    return { socket: conn, pid }
  } catch (e) {
    log('debug', 'no warm adapter; it starts cold', { error: String(e) })
    return undefined
  }
}
