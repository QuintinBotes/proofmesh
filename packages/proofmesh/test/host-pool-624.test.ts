import { describe, expect, it } from 'vitest'
import { hostEnv } from '../src/cli/host-heap.js'

// FR10720 to FR10721 (#624): the index host's thread pool; FR10721 is the entries in policy/traceability.json and the CHANGELOG line.
describe('#624 cold index: the index host thread pool', () => {
  it('FR10720: the index host runs with 16 pool threads unless UV_THREADPOOL_SIZE is set, and keeps only allowlisted variables', () => {
    const env = hostEnv({ PATH: '/bin', SECRET_TOKEN: 'x', PROOFMESH_LOG_LEVEL: 'debug' })
    expect(env).toEqual({ PATH: '/bin', PROOFMESH_LOG_LEVEL: 'debug', UV_THREADPOOL_SIZE: '16', PROOFMESH_INDEX_HOST: '1' })
    expect(hostEnv({ UV_THREADPOOL_SIZE: '4' }).UV_THREADPOOL_SIZE).toBe('4')
  })
})
