import fs from 'node:fs'
import path from 'node:path'
import { sha256 } from '../core/hash.js'

const OBJECT_HASH = /^[0-9a-f]{64}$/

export type Integrity = { status: 'verified' } | { status: 'failed'; actual_hash: string } | { status: 'unavailable' }

/** Content-addressed evidence objects. An object is stored and verified before anything may reference it. */
export class EvidenceStore {
  constructor(private readonly dataDir: string) {}

  objectPath(hash: string): string {
    if (!OBJECT_HASH.test(hash)) throw new Error(`${JSON.stringify(hash)} is not a sha256 object hash`)
    return path.join(this.dataDir, 'objects', 'sha256', hash.slice(0, 2), hash.slice(2, 4), hash)
  }

  /** Objects written with durable 'later', which flush() makes durable. */
  private unsynced: string[] = []
  /** Directories this store has made, so each is made once (#32). */
  private made = new Set<string>()
  private mkdir(dir: string): void {
    if (!this.made.has(dir)) { fs.mkdirSync(dir, { recursive: true }); this.made.add(dir) }
  }

  /**
   * durable false skips the fsync: for copies of files still in the working tree, whose every read is checked against the hash anyway.
   * durable 'later' defers it to flush(), which runs every deferred fsync off the main thread: an index captures thousands of files, and
   * one fsync after each was most of its capture time (#32). Whatever references such an object awaits flush() before it is published.
   */
  put(content: Uint8Array, durable: boolean | 'later' = true): string {
    const hash = sha256(content)
    const target = this.objectPath(hash)
    if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === hash) {
      // Another run may have put it 'later' and stopped before its flush: what cites it here makes it durable too.
      if (durable === 'later') this.unsynced.push(target)
      return hash
    }
    const tmpDir = path.join(this.dataDir, 'objects', 'tmp')
    this.mkdir(tmpDir)
    const tmp = path.join(tmpDir, `${hash}.${process.pid}.${Date.now()}`)
    const fd = fs.openSync(tmp, 'w', 0o600)
    try {
      fs.writeSync(fd, content)
      if (durable === true) fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (sha256(fs.readFileSync(tmp)) !== hash) throw new Error(`object ${hash} failed verification after write`)
    this.installVerified(tmp, hash, durable === 'later')
    return hash
  }

  /**
   * put(content, 'later') for many objects, their file operations 32 at a time on the thread pool rather than one after another on the
   * main thread: an index writes one cached-facts object per file, and on a large repository those writes were much of its analysis (#627).
   * Returns each content's hash, in order; equal contents are written once.
   */
  async putAllLater(contents: Uint8Array[]): Promise<string[]> {
    const hashes = contents.map((c) => sha256(c)), first = new Map<string, Uint8Array>()
    hashes.forEach((h, i) => { if (!first.has(h)) first.set(h, contents[i]!) })
    const unique = [...first]
    for (let i = 0; i < unique.length; i += 32) await Promise.all(unique.slice(i, i + 32).map(([hash, content]) => this.putLaterAsync(hash, content)))
    return hashes
  }

  private async putLaterAsync(hash: string, content: Uint8Array): Promise<void> {
    const target = this.objectPath(hash)
    const found = await fs.promises.readFile(target).catch(() => undefined)
    if (found && sha256(found) === hash) { this.unsynced.push(target); return }
    const tmpDir = path.join(this.dataDir, 'objects', 'tmp')
    this.mkdir(tmpDir)
    const tmp = path.join(tmpDir, `${hash}.${process.pid}.${Date.now()}`)
    await fs.promises.writeFile(tmp, content, { mode: 0o600 })
    if (sha256(await fs.promises.readFile(tmp)) !== hash) throw new Error(`object ${hash} failed verification after write`)
    const dir = path.dirname(target)
    if (!this.made.has(dir)) { await fs.promises.mkdir(dir, { recursive: true }); this.made.add(dir) }
    await fs.promises.chmod(tmp, 0o444)
    await fs.promises.rename(tmp, target)
    this.unsynced.push(target)
  }

  /** Install a staged file whose bytes have already been verified against the digest. */
  installVerified(staged: string, hash: string, deferSync: boolean): void {
    const target = this.objectPath(hash)
    this.mkdir(path.dirname(target))
    fs.chmodSync(staged, 0o444)
    fs.renameSync(staged, target)
    if (deferSync) this.unsynced.push(target)
  }

  /** Makes every object put with durable 'later' so far, written or found, durable: an fsync of each, a few at a time on the thread pool. */
  async flush(): Promise<void> {
    const paths = this.unsynced
    this.unsynced = []
    for (let i = 0; i < paths.length; i += 64) {
      await Promise.all(paths.slice(i, i + 64).map(async (p) => {
        const fh = await fs.promises.open(p, 'r')
        try { await fh.sync() } finally { await fh.close() }
      }))
    }
  }

  read(hash: string): Buffer | undefined {
    if (!OBJECT_HASH.test(hash)) return undefined
    const p = this.objectPath(hash)
    return fs.existsSync(p) ? fs.readFileSync(p) : undefined
  }

  size(hash: string): number | undefined {
    if (!OBJECT_HASH.test(hash)) return undefined
    const p = this.objectPath(hash)
    return fs.existsSync(p) ? fs.statSync(p).size : undefined
  }

  verify(hash: string): { integrity: Integrity; content?: Buffer } {
    const content = this.read(hash)
    if (!content) return { integrity: { status: 'unavailable' } }
    const actual = sha256(content)
    return actual === hash ? { integrity: { status: 'verified' }, content } : { integrity: { status: 'failed', actual_hash: actual } }
  }
}
