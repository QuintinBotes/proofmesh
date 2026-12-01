import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { sha256 } from '../core/hash.js'
import { gunzipSync, gzipSync } from 'node:zlib'
import { terrainArea, type GalaxyHeader } from './galaxy.js'

/**
 * The Terrain reads the Galaxy by area. The overview is the area level: the areas, their bundles and the cells down to each area's
 * own cell. An area's payload holds its symbols (a run of points, since the Galaxy lists them area by area), the cells inside it and
 * its files, and each symbol's file. Each is the Galaxy's own container: u32 header length, the JSON header, padding to four bytes, then the sections.
 */
type Parts = Buffer[]
const projected = new WeakMap<Buffer, Promise<Parts>>()

type Section = [string, Buffer]
function pack(header: Record<string, unknown>, sections: Section[]): Buffer {
  const offsets: Record<string, number> = {}
  let at = 0
  for (const [key, bytes] of sections) { offsets[key] = at; at += bytes.length + ((4 - (bytes.length % 4)) % 4) }
  const json = Buffer.from(JSON.stringify({ ...header, offsets, bytes: Object.fromEntries(sections.map(([key, b]) => [key, b.length])) }))
  const body = Buffer.alloc(at)
  for (const [key, bytes] of sections) bytes.copy(body, offsets[key]!)
  const prefix = Buffer.alloc(4 + Math.ceil(json.length / 4) * 4)
  prefix.writeUInt32LE(json.length)
  json.copy(prefix, 4)
  return gzipSync(Buffer.concat([prefix, body]), { level: 6 })
}

/** The Galaxy's area cells, as the Observatory's terrainOf finds them: an area's cell, or its directory's own files when it has fewer than two directories and also has subdirectories. */
function areaCells(areas: GalaxyHeader['areas'], parent: Int32Array, names: string[]): Int32Array {
  const paths: string[] = new Array(parent.length), own = new Int32Array(parent.length).fill(-1), byPath = new Map<string, number>()
  parent.forEach((p, i) => {
    paths[i] = p < 0 ? '' : names[i] ? (paths[p] ? `${paths[p]}/${names[i]}` : names[i]!) : paths[p]!
    if (p >= 0 && !names[i]) own[p] = i
  })
  parent.forEach((p, i) => { if (names[i] || p < 0) byPath.set(paths[i]!, i) })
  return Int32Array.from(areas, (a) => {
    const path = a.name === '(root)' ? '' : a.name, at = byPath.get(path)
    return !a.count || at === undefined ? -1 : path.split('/').length < 2 && own[at]! >= 0 ? own[at]! : at
  })
}

/**
 * Front-codes names (#425): each name's count of leading UTF-16 units it shares with the one before (up to 255, never splitting a surrogate pair),
 * and its remaining text, one per line. Names near each other in name order share long path prefixes.
 */
export function frontCode(list: string[]): { shared: Buffer; text: Buffer } {
  const shared = Buffer.alloc(list.length)
  let prev = ''
  const tails = list.map((n, i) => {
    let k = 0
    for (const max = Math.min(255, prev.length, n.length); k < max && prev.charCodeAt(k) === n.charCodeAt(k);) k++
    if (k && (prev.charCodeAt(k - 1) & 0xfc00) === 0xd800) k--
    shared[i] = k
    prev = n
    return n.slice(k)
  })
  return { shared, text: Buffer.from(tails.join('\n')) }
}

function split(full: Buffer): Parts {
  const raw = gunzipSync(full)
  const length = raw.readUInt32LE(0)
  const header = JSON.parse(raw.toString('utf8', 4, 4 + length)) as GalaxyHeader
  const base = 4 + Math.ceil(length / 4) * 4, n = header.nodes, m = header.cells, o = header.offsets
  const bytes = (key: keyof GalaxyHeader['offsets'], size: number) => raw.subarray(base + o[key], base + o[key] + size)
  const parent = new Int32Array(raw.buffer.slice(raw.byteOffset + base + o.cell_parent, raw.byteOffset + base + o.cell_parent + m * 4))
  const cellNames = bytes('cell_names', header.cell_names_bytes).toString('utf8').split('\n')
  const rects = bytes('cell_rects', m * 8), counts = bytes('cell_count', m * 4), degree = bytes('degree', n * 4), kind = bytes('kind', n), positions = bytes('positions', n * 4)
  const names = bytes('names', header.names_bytes).toString('utf8').split('\n')
  const linkPairs = new Uint32Array(raw.buffer.slice(raw.byteOffset + base + o.links, raw.byteOffset + base + o.links + header.links * 8)), areaOfNode = new Uint16Array(raw.buffer.slice(raw.byteOffset + base + o.area, raw.byteOffset + base + o.area + n * 2))
  // A link goes with the area of its source, so it is read once, with the first of its two ends' areas to be asked for.
  const linksOf: number[][] = header.areas.map(() => [])
  for (let j = 0; j < header.links; j++) linksOf[areaOfNode[linkPairs[j * 2]!]!]!.push(linkPairs[j * 2]!, linkPairs[j * 2 + 1]!)
  const areaCell = areaCells(header.areas, parent, cellNames)
  // A cell's subtree is the run after it, so an area's inner cells are one run.
  const size = new Uint32Array(m).fill(1)
  for (let i = m - 1; i > 0; i--) size[parent[i]!]! += size[i]!
  const inside = new Int32Array(m).fill(-1)
  areaCell.forEach((c, k) => { for (let i = c + 1; c >= 0 && i < c + size[c]!; i++) inside[i] = k })
  const keep: number[] = [], newOf = new Int32Array(m).fill(-1)
  for (let i = 0; i < m; i++) if (inside[i]! < 0) { newOf[i] = keep.length; keep.push(i) }
  const cellSections = (from: number[], parentOf: (i: number) => number, nameOf: (i: number) => string): Section[] => [
    ['cell_rects', Buffer.concat(from.map((i) => rects.subarray(i * 8, i * 8 + 8)))],
    ['cell_parent', Buffer.from(Int32Array.from(from, parentOf).buffer)],
    ['cell_count', Buffer.concat(from.map((i) => counts.subarray(i * 4, i * 4 + 4)))],
    ['cell_names', Buffer.from(from.map(nameOf).join('\n'))],
  ]
  const overview = pack(
    { format: header.format, snapshot_id: header.snapshot_id, nodes: n, areas: header.areas, kinds: header.kinds, bundles: header.bundles, relationship_types: header.relationship_types, cells: keep.length, area_cells: Array.from(areaCell, (c) => (c < 0 ? -1 : newOf[c]!)) },
    [...cellSections(keep, (i) => (parent[i]! < 0 ? -1 : newOf[parent[i]!]!), (i) => cellNames[i]!), ['hulls', bytes('hulls', header.hull_values * 2)]],
  )
  // Each area's files, and where each of the Galaxy's files is among its area's: a symbol's file is sent as that index.
  const filesOf = new Map<string, string[]>(), localOf = new Uint32Array(header.files.length)
  header.files.forEach((f, gi) => { const a = terrainArea(f), list = filesOf.get(a) ?? filesOf.set(a, []).get(a)!; localOf[gi] = list.length; list.push(f) })
  const fileOf = new Uint32Array(raw.buffer.slice(raw.byteOffset + base + o.file, raw.byteOffset + base + o.file + n * 4))
  let start = 0
  const areas = header.areas.map((a, k) => {
    const from = start, to = start + a.count, c = areaCell[k]!
    start = to
    const inner = c < 0 ? [] : Array.from({ length: size[c]! - 1 }, (_, j) => c + 1 + j)
    const coded = frontCode(names.slice(from, to)), files = filesOf.get(a.name) ?? [], codedFiles = frontCode(files)
    // A symbol's file: an index into the area's files, 16 bits while they fit, its all ones for a file not among them.
    const wide = files.length >= 0xffff, held = fileOf.subarray(from, to)
    const own = wide ? Uint32Array.from(held, (g) => (g === 0xffffffff ? g : localOf[g]!)) : Uint16Array.from(held, (g) => (g === 0xffffffff ? 0xffff : localOf[g]!))
    return pack(
      { area: k, nodes: a.count, cells: inner.length, file_count: files.length, file_wide: wide },
      [['degree', degree.subarray(from * 4, to * 4)], ['kind', kind.subarray(from, to)], ['positions', positions.subarray(from * 4, to * 4)],
        ['shared', coded.shared], ['names', coded.text], ['file_shared', codedFiles.shared], ['file_names', codedFiles.text], ['file', Buffer.from(own.buffer)], ['links', Buffer.from(Uint32Array.from(linksOf[k]!).buffer)], ...cellSections(inner, (i) => (parent[i] === c ? -1 : parent[i]! - c - 1), (i) => cellNames[i]!)],
    )
  })
  return [overview, ...areas]
}

const file = (dataDir: string, full: Buffer) => path.join(dataDir, 'cache', `terrain-v3-${sha256(full)}.bin`)
const encode = (parts: Parts) => Buffer.concat([Buffer.from(Uint32Array.from([parts.length, ...parts.map((p) => p.length)]).buffer), ...parts])
function decode(all: Buffer): Parts {
  const count = all.readUInt32LE(0)
  let at = 4 + count * 4
  return Array.from({ length: count }, (_, i) => { const len = all.readUInt32LE(4 + i * 4); at += len; return all.subarray(at - len, at) })
}

async function cached(dataDir: string, full: Buffer): Promise<Parts> {
  const target = file(dataDir, full)
  try { return decode(await fs.readFile(target)) } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const parts = split(full)
  const tmp = target + '.' + randomUUID() + '.tmp'
  try {
    await fs.writeFile(tmp, encode(parts), { flag: 'wx', mode: 0o600 })
    await fs.rename(tmp, target)
  } finally { await fs.rm(tmp, { force: true }) }
  return parts
}

function parts(dataDir: string, full: Buffer): Promise<Parts> {
  let pending = projected.get(full)
  if (!pending) {
    pending = cached(dataDir, full).catch((error) => { projected.delete(full); throw error })
    projected.set(full, pending)
  }
  return pending
}

/** The area level of a Galaxy, gzipped. */
export async function terrainPayload(dataDir: string, full: Buffer): Promise<Buffer> { return (await parts(dataDir, full))[0]! }
/** One area's symbols, cells and files, gzipped; undefined when the Galaxy has no such area. */
export async function terrainAreaPayload(dataDir: string, full: Buffer, area: number): Promise<Buffer | undefined> { return (await parts(dataDir, full))[area + 1] }
