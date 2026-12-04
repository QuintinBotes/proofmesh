import type Database from 'better-sqlite3'

/**
 * Work the index host does while it waits for an adapter's reply, when its main thread has nothing else to do (#624). Jobs run a slice of
 * a few milliseconds at a time, each slice one transaction, with a turn of the event loop between slices. No slice runs within `quietMs` of
 * the last output read (`lastRead`): a reply of megabytes comes a pipe's worth at a time, and the adapter cannot write on until it is read.
 * Every job is one a later stage does anyway for what is still undone: a job that fails stops the rest, and `stop` before that stage drops
 * what is left.
 */
export function idleWork(db: Database.Database, lastRead: () => number, sliceMs = 2, quietMs = 5): { add: (job: () => void) => void; during: <T>(wait: Promise<T>) => Promise<T>; stop: () => void } {
  const jobs: Array<() => void> = []
  let stopped = false
  const stop = () => { stopped = true; jobs.length = 0 }
  return {
    add: (job) => { if (!stopped) jobs.push(job) },
    during: async (wait) => {
      let settled = false
      wait.then(() => { settled = true }, () => { settled = true })
      while (!settled && jobs.length) {
        if (performance.now() - lastRead() < quietMs) { await new Promise((resolve) => setTimeout(resolve, 1)); continue }
        try {
          if (!db.open || db.inTransaction) throw new Error('the database is not free')
          const until = performance.now() + sliceMs
          db.transaction(() => { while (jobs.length && performance.now() < until) jobs.shift()!() })()
        } catch { stop() }
        await new Promise((resolve) => setImmediate(resolve))
      }
      return wait
    },
    stop,
  }
}
