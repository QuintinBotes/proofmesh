// `proofmesh docs <repository> --out <dir>` (#607): the architecture and API spec of a repository's current snapshot, as Markdown files.
import fs from 'node:fs'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { renderDocs } from '../query/docs.js'

export function runDocs(dataDir: string, rest: string[], take: (a: string[], f: string) => string | undefined): number {
  const opts = [...rest], out = take(opts, '--out')
  if (opts.length !== 1 || !out) throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh docs <repository> --out <dir>')
  const docs = renderDocs(dataDir, opts[0]!)
  fs.mkdirSync(out, { recursive: true })
  for (const [name, text] of Object.entries(docs.files)) fs.writeFileSync(path.join(out, name), text)
  console.log(`wrote ${Object.keys(docs.files).join(' and ')} to ${out} from snapshot ${docs.snapshot.id}${docs.snapshot.commit ? ` at commit ${docs.snapshot.commit}` : ''}`)
  return 0
}
