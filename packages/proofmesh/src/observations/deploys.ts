// Deployment events from a file a person provides (#592, FR4300 to FR4309): (service, env, commit, deployed_at) rows as JSON or CSV, and what was live in a window.
// A fact holds in production from deploy time, not commit time. Nothing connects anywhere; the file is untrusted and is checked against schemas/deploys/0.1.schema.json.
import type Database from 'better-sqlite3'
import fs from 'node:fs'
import { ProofmeshError } from '../core/errors.js'
import { check } from '../core/schemas.js'
import type { Deployment } from '../meshstore/catalog.js'
import { csv } from './queries.js'

export type DeployFile = { source?: string; deployments: Array<{ service: string; env: string; commit: string; deployed_at: string }> }

const MAX_FILE = 256 * 1024 * 1024
const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/

export function readDeploys(file: string): DeployFile {
  const bad = (why: string) => new ProofmeshError('INVALID_ARGUMENT', `${file} is not a deployment events file: ${why}`)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
  if (fs.statSync(file).size > MAX_FILE) throw bad('over 256 MiB')
  const text = fs.readFileSync(file, 'utf8')
  let doc: unknown
  if (/^\s*[[{]/.test(text)) {
    try { doc = JSON.parse(text) } catch (e) { throw bad((e as Error).message) }
    if (Array.isArray(doc)) doc = { deployments: doc }
  } else {
    const [head, ...body] = csv(text)
    doc = { deployments: body.map((r) => Object.fromEntries((head ?? []).map((h, i) => [h.trim(), (r[i] ?? '').trim()]))) }
  }
  const problem = check('deploys/0.1.schema.json', doc)
  if (problem) throw bad(problem)
  const d = doc as DeployFile
  for (const e of d.deployments) if (!RFC3339.test(e.deployed_at) || Number.isNaN(Date.parse(e.deployed_at))) throw bad(`deployed_at ${JSON.stringify(e.deployed_at)} is not an RFC 3339 date-time with an offset`)
  return d
}

/** One commit named two ways is one commit when the shorter is a prefix of the longer. */
export const sameCommit = (a: string, b: string) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x.startsWith(y) || y.startsWith(x) }

/** Per service and environment, the deploys that ran during a window, oldest first: the one live when it opened, then each deploy inside it. `unknown_before` when no deploy precedes the window. */
export type Live = {
  imported: boolean; known: boolean; window: { from: string; to: string }; snapshot_commit: string | null
  environments: Array<{ service: string; env: string; unknown_before: boolean; commits: Array<{ commit: string; deployed_at: string; matches_snapshot: boolean | null }> }>
  note: string
}

const ms = (iso: string) => Date.parse(iso)

export function liveDuring(events: Deployment[], window: { from: string; to: string }, snapshotCommit: string | null): Live {
  const groups = new Map<string, Deployment[]>()
  for (const e of events) { const k = JSON.stringify([e.service, e.env]); groups.set(k, [...(groups.get(k) ?? []), e]) }
  const environments: Live['environments'] = []
  for (const g of [...groups.values()].sort((a, b) => (`${a[0]!.service}/${a[0]!.env}` < `${b[0]!.service}/${b[0]!.env}` ? -1 : 1))) {
    const sorted = g.sort((a, b) => ms(a.deployed_at) - ms(b.deployed_at))
    const before = sorted.filter((e) => ms(e.deployed_at) <= ms(window.from)).at(-1)
    const live = [...(before ? [before] : []), ...sorted.filter((e) => ms(e.deployed_at) > ms(window.from) && ms(e.deployed_at) <= ms(window.to))]
    if (live.length) environments.push({ service: g[0]!.service, env: g[0]!.env, unknown_before: !before, commits: live.map((e) => ({ commit: e.commit, deployed_at: e.deployed_at, matches_snapshot: snapshotCommit ? sameCommit(e.commit, snapshotCommit) : null })) })
  }
  const known = environments.some((e) => !e.unknown_before)
  const note = !events.length ? 'No deployment events are imported (observe import-deploys), so the commit live during the window is unknown and the static facts may describe code that was not running.'
    : !environments.length ? `No imported deploy is at or before ${window.to}, so the commit live during the window is unknown.`
    : !known ? 'No imported deploy precedes the window, so the commit live when it opened is unknown.'
    : environments.some((e) => e.commits.length > 1) ? 'A deploy landed inside the window, so the observations mix more than one commit.'
    : environments.every((e) => e.commits.every((c) => c.matches_snapshot === false)) ? "The commit live during the window is not the snapshot's commit, so the static facts may differ from the code that ran."
    : 'The commit live during the window is given per environment; where it is not the snapshot commit the static facts may differ from what ran.'
  return { imported: events.length > 0, known, window, snapshot_commit: snapshotCommit, environments, note }
}

/** The commit a sealed snapshot was cut from, when it was cut from a git checkout. */
export function snapshotCommit(db: Database.Database): string | null {
  const git = db.prepare("select value from meta where key = 'git'").pluck().get() as string | undefined
  return (JSON.parse(git ?? '{}').commit as string | undefined) ?? null
}
