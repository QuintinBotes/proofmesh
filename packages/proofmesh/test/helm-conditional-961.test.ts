import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, withSnapshot } from './helpers.js'

// #961 a Helm workload written inside {{ if }}, {{ with }} or {{ range }} is conditional (FR10000 to FR10002); FR10003 is the traceability.
const DEPLOYMENT = (name: string) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    spec:
      containers:
      - name: ${name}
        image: shop/${name}:1
`

describe('#961 a Helm workload inside a template block says it is conditional', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'chart/templates/worker.yaml': `{{- if .Values.worker.enabled }}\n${DEPLOYMENT('worker')}{{- end }}\n`,
      'chart/templates/always.yaml': `${DEPLOYMENT('always')}`,
      'chart/templates/nested.yaml': `{{- if .Values.a }}\n{{- range .Values.queues }}\n${DEPLOYMENT('nested')}{{- end }}\n{{- end }}\n---\n${DEPLOYMENT('after')}`,
      'chart/templates/branch.yaml': `{{- if .Values.blue }}\n---\n${DEPLOYMENT('blue')}{{- else }}\n---\n${DEPLOYMENT('green')}{{- end }}\n---\n${DEPLOYMENT('plain')}`,
      'chart/templates/service.yaml': `{{- with .Values.svc }}\napiVersion: v1\nkind: Service\nmetadata:\n  name: workersvc\nspec:\n  selector:\n    app: worker\n{{- end }}\n`,
    }))
  }, 300000)

  const conditional = () => withSnapshot(dataDir, (db) => Object.fromEntries((db.prepare("select name, json_extract(detail, '$.conditional') as c from symbol where kind in ('workload', 'service')").all() as Array<{ name: string; c: string | null }>).map((r) => [`${r.name}`, r.c])))

  it('FR10000 a workload or Service inside if, with or range carries detail.conditional naming the actions, and one outside any block carries none', () => {
    expect(conditional()).toEqual({
      worker: 'if .Values.worker.enabled',
      always: null,
      nested: 'if .Values.a and range .Values.queues',
      after: null,
      blue: 'if .Values.blue',
      green: 'else, after if .Values.blue',
      plain: null,
      workersvc: 'with .Values.svc',
    })
  }, 240000)

  it('FR10001 the rows a conditional workload carries say so, and those of one outside a block do not', () => {
    withSnapshot(dataDir, (db) => {
      const images = rows(db, 'references').filter((r) => r.detail?.rule === 'k8s_image')
      expect(Object.fromEntries(images.map((r) => [r.from.split('/').pop(), r.detail?.conditional ?? null]))).toMatchObject({ worker: 'if .Values.worker.enabled', always: null })
    })
  }, 240000)

  it('FR10002 find_symbols and get_symbol say a conditional workload exists only when the chart renders it', () => {
    const answer = tool(dataDir, 'find_symbols', { kinds: ['workload'] })
    expect(JSON.stringify(answer.limitations)).toContain('exist only when the chart renders it')
    const worker = (answer.data as { symbols: Array<{ name: string; conditional?: string }> }).symbols.find((s) => s.name === 'worker')!
    expect(worker.conditional).toBe('if .Values.worker.enabled')
    expect((answer.data as { symbols: Array<{ name: string; conditional?: string }> }).symbols.find((s) => s.name === 'always')!.conditional).toBeUndefined()
  }, 240000)
})
