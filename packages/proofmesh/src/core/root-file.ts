import fs from 'node:fs'
import path from 'node:path'
import { ProofmeshError } from './errors.js'

/** A repository's own data file (`.proofmesh/practices.yaml`): it must stay inside the root and under 1 MiB; none is undefined. */
export function readRootFile(root: string, relative: string, label: string): string | undefined {
  try {
    const real = fs.realpathSync(path.join(root, relative))
    if (path.relative(fs.realpathSync(root), real).split(path.sep)[0] === '..') throw new ProofmeshError('INVALID_ARGUMENT', `${label}: ${relative} points outside the registered root`)
    if (fs.statSync(real).size > 1048576) throw new ProofmeshError('INVALID_ARGUMENT', `${label}: ${relative} is over 1 MiB`)
    return fs.readFileSync(real, 'utf8')
  } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined
    throw e
  }
}
