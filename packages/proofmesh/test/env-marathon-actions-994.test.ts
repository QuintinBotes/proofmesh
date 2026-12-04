import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

const WORKFLOW = `name: publish
env:
  TOP: a
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      JOB_VAR: j
    steps:
      - name: Build
        env:
          CHARTS: \${{ steps.list.outputs.charts }}
          UNUSED: x
        run: |
          set -euo pipefail
          read -ra charts <<< "\${CHARTS}"
          echo "$TOP $JOB_VAR $OTHER"
      - name: Verify
        env:
          HEAD_SHA: \${{ github.sha }}
        if: env.HEAD_SHA != ''
        run: echo \${{ env.HEAD_SHA }}
`

describe('#994 Marathon and workflow step environment', () => {
  it('FR10359 FR10360 FR10361 FR10362 a Marathon env object defines variables; a step reads what its run script or env expression names from the workflow, job or step env', async () => {
    const { dataDir } = await indexedRepo({
      'DCOS/manifest/cart.json': '{\n  "id": "/cart",\n  "env": {\n    "REDIS_HOST": "redis.example",\n    "CATALOGUE_URL": {"secret": "s"}\n  }\n}\n',
      'package.json': '{"name":"x","env":{"NOT_A_DEFINER":"1"}}\n',
      '.github/workflows/publish.yml': WORKFLOW,
    })
    withSnapshot(dataDir, (db) => {
      const row = (type: string) => (db.prepare(`select a.type, t.name, f.path, e.start_line as line, a.detail from assertion a join symbol t on t.id = a.target_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = ? and t.kind = 'env_var' order by f.path, e.start_line, t.name`).all(type) as Array<{ name: string; path: string; line: number; detail: string }>).map((r) => [r.path, r.line, r.name, JSON.parse(r.detail).form])
      expect(row('defines_env').filter((r) => String(r[0]).startsWith('DCOS'))).toEqual([['DCOS/manifest/cart.json', 4, 'REDIS_HOST', 'marathon'], ['DCOS/manifest/cart.json', 5, 'CATALOGUE_URL', 'marathon']])
      expect(row('defines_env').some((r) => r[2] === 'NOT_A_DEFINER')).toBe(false)
      expect(row('reads_env').map((r) => [r[1], r[2]])).toEqual([[16, 'CHARTS'], [17, 'JOB_VAR'], [17, 'TOP'], [22, 'HEAD_SHA']])
    })
  }, 240000)
})
