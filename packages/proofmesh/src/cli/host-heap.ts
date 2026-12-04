import { spawn } from 'node:child_process'
import v8 from 'node:v8'
import { ProofmeshError } from '../core/errors.js'
import { HOST_MEMORY_ENV, hostHeapMb, NODE_GC_FLAGS } from '../indexer/memory.js'

const FLAG = '--max-old-space-size='
/** V8's fatal error when the heap limit is reached; it then aborts the process, so the exit is SIGABRT (134 under a shell). */
const OUT_OF_HEAP = /FATAL ERROR: .*(Allocation failed - JavaScript heap out of memory|heap out of memory)/i
const HOST_MARKER = 'PROOFMESH_INDEX_HOST'
/** What a child's environment keeps: the variables the index and its git and .NET children read, never the rest. */
const KEEP = /^(PATH|HOME|USER|LOGNAME|TMPDIR|LANG|LC_.*|PROOFMESH_.*|DOTNET_.*|NUGET_.*|GIT_.*|XDG_.*|NODE_EXTRA_CA_CERTS|NODE_COMPILE_CACHE|UV_THREADPOOL_SIZE|SSL_CERT_.*)$/
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGKILL: 137 }
const SHUTDOWN_GRACE_MS = 5_000

/** The old-space limit this process runs under, in MB: the flag it was started with, else what V8 reports. */
export const heapLimitMb = (): number => {
  const flag = [...process.execArgv].reverse().find((a) => a.startsWith(FLAG))
  return flag ? Number(flag.slice(FLAG.length)) : Math.round(v8.getHeapStatistics().heap_size_limit / 1048576)
}

/** The index host is the process that holds every relationship until the write; it starts under the rule's heap, not Node's default. */
export const needsHeap = (): boolean => !process.env[HOST_MARKER]

/** Whether a host's stderr and exit say V8 aborted it at the heap limit: its fatal-error text and an abort, not just words an adapter's error repeats. */
const aborted = (code: number | null, signal: NodeJS.Signals | null) => signal === 'SIGABRT' || code === 134
export const diedOfHeap = (stderr: string, code: number | null, signal: NodeJS.Signals | null): boolean => OUT_OF_HEAP.test(stderr) && aborted(code, signal)

export function hostOutOfMemory(mb: number): ProofmeshError {
  return new ProofmeshError('BUDGET_EXCEEDED', `the index host ran out of memory at its heap limit of ${mb} MB; raise it with ${HOST_MEMORY_ENV} (a whole number of MB), or index fewer files at a time`, { detail: 'host_out_of_memory', setting: HOST_MEMORY_ENV, heap_mb: mb })
}

/** The outer process holds an IPC channel to its host; when that closes the outer process is gone (even by SIGKILL), and the host stops with it. */
export function stopWithOuterProcess(): void {
  if (!process.channel) return
  process.channel.unref()
  process.on('disconnect', () => process.kill(process.pid, 'SIGTERM'))
}

/**
 * The index host's environment: the allowlisted variables, the host marker, and a thread pool of 16 unless one is set. The pool runs every
 * file write and fsync of the cached facts while analysis goes on; with Node's 4 threads a batch's writes queued behind the fsyncs of the
 * one before, and the adapters waited for the host (#624).
 */
export const hostEnv = (from: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(from)) if (KEEP.test(k)) env[k] = v
  env.UV_THREADPOOL_SIZE ||= '16'
  env[HOST_MARKER] = '1'
  return env
}

/** The Node flags the index host starts with: the GC flags, then the heap the rule chose, then this process's own flags, which so win. */
export const hostNodeArgs = (mb: number): string[] => [...NODE_GC_FLAGS, `${FLAG}${mb}`, ...process.execArgv]

/**
 * Runs this CLI again under `--max-old-space-size` from the machine rule and resolves with its exit code, and how it died when that was a
 * signal or a non-zero exit, or rejects with a named error when the child died of heap exhaustion. No shell, an allowlisted environment,
 * signals passed on. The grace period applies only after a shutdown signal.
 */
export function runUnderHeap(argv: string[]): Promise<{ code: number; died?: string }> {
  // A heap flag the person gave the outer process stands; it is passed on last, so it wins over the rule's.
  const given = [...process.execArgv].reverse().find((a) => a.startsWith(FLAG))
  const mb = given ? Number(given.slice(FLAG.length)) : hostHeapMb().mb
  return new Promise((resolve, reject) => {
    const env = hostEnv(process.env)
    const ownGroup = process.platform !== 'win32'
    const child = spawn(process.execPath, [...hostNodeArgs(mb), process.argv[1]!, ...argv], { stdio: ['inherit', 'inherit', 'pipe', 'ipc'], env, detached: ownGroup })
    // stderr is passed through and scanned, since V8 names the exhaustion there, once, as it aborts, ahead of a long stack trace.
    let tail = '', exhausted = false
    child.stderr!.on('data', (c: Buffer) => { process.stderr.write(c); const seen = tail + c.toString('utf8'); exhausted ||= OUT_OF_HEAP.test(seen); tail = seen.slice(-64) })
    let shutdown: NodeJS.Timeout | undefined
    let forced: typeof SIGNALS[number] | undefined
    const pass = (s: typeof SIGNALS[number]) => {
      child.kill(s)
      shutdown ??= setTimeout(() => {
        forced = s
        // A synchronous SQLite or file operation can keep the host from handling the signal.
        // Kill its group so a metrics process cannot be left behind with the host.
        if (ownGroup && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL') } catch { /* the group has exited */ }
        } else child.kill('SIGKILL')
      }, SHUTDOWN_GRACE_MS).unref()
    }
    for (const s of SIGNALS) process.on(s, pass)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(shutdown)
      for (const s of SIGNALS) process.off(s, pass)
      if (forced && signal === 'SIGKILL') resolve({ code: SIGNAL_EXIT_CODES[forced], died: `did not stop after ${forced} and was killed by SIGKILL` })
      else if (exhausted && aborted(code, signal)) reject(hostOutOfMemory(mb))
      else resolve({
        code: code ?? (signal ? (SIGNAL_EXIT_CODES as Partial<Record<NodeJS.Signals, number>>)[signal] ?? 128 : 1),
        ...(signal ? { died: `was killed by signal ${signal}` } : code ? { died: `exited with code ${code}` } : {}),
      })
    })
  })
}
