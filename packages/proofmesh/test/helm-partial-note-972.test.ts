import { beforeAll, describe, expect, it, vi } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

// #972 the partial-read note on every find_symbols answer that could hold a workload (FR10081, FR10082), and a Helm Deployment whose list item is only an
// action (FR10080); FR10083 is the traceability.
const UNREAD = (name: string, extra = '') => `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Values.${name} }}\n${extra}`

// A loop whose first line is `- {{ toYaml ... }}` with keys under it: the item renders to a mapping, which is no valid YAML before rendering.
const WEBHOOK = `{{- if .Values.webhook.enabled }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: events-webhook
spec:
  template:
    spec:
      containers:
      - name: events-webhook
        image: shop/events-webhook:1
      {{- with .Values.webhook.topologySpreadConstraints }}
      topologySpreadConstraints:
      {{- range $constraint := . }}
      - {{ toYaml $constraint | nindent 8 | trim }}
        {{- if not $constraint.labelSelector }}
        labelSelector:
          matchLabels:
            app: events-webhook
        {{- end }}
      {{- end }}
      {{- end }}
{{- end }}
`

describe('#972 a partly read Helm manifest is named in find_symbols, and a bare-action list item does not hide its Deployment', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'chart/templates/events-webhook/deployment.yaml': WEBHOOK,
      'chart/templates/events-webhook/service.yaml': `{{- if .Values.webhook.enabled }}\napiVersion: v1\nkind: Service\nmetadata:\n  name: events-webhook\nspec:\n  selector:\n    app: events-webhook\n{{- end }}\n`,
      'chart/templates/a.yaml': UNREAD('a'),
      'chart/templates/b.yaml': UNREAD('b'),
      'chart/templates/z-text.yaml': UNREAD('z', '  labels:\n    app: events-webhook\n'),
    }))
  }, 300000)

  const answer = (input: Record<string, unknown>) => tool(dataDir, 'find_symbols', input)
  const note = (a: { limitations?: unknown }) => (a.limitations as string[]).find((l) => l.includes('read only in part'))

  it('FR10080 the Deployment with a bare-action list item is recorded, conditional, and its file stays partial', () => {
    withSnapshot(dataDir, (db) => {
      expect(db.prepare("select json_extract(detail, '$.conditional') from symbol where kind = 'workload' and name = 'events-webhook'").pluck().get()).toBe('if .Values.webhook.enabled')
      expect(db.prepare("select disposition_detail from file where path = 'chart/templates/events-webhook/deployment.yaml'").pluck().get()).toBe('templated:helm')
    })
  }, 240000)

  it('FR10081 an answer that has rows carries the note, as one without rows does, and a query that cannot hold a workload does not', () => {
    const rowsAnswer = answer({ text: 'events-webhook' })
    expect((rowsAnswer.data as { symbols: unknown[] }).symbols.length).toBeGreaterThan(1)
    expect(note(rowsAnswer)).toContain('a workload or service in them may be missing')
    expect(note(answer({ text: 'nothing-like-this' }))).toBeDefined()
    expect(note(answer({ text: 'events-webhook', kinds: ['function'] }))).toBeUndefined()
  }, 240000)

  it('FR10082 the note names the files matching the query by path, then by text, then the rest, and counts the others', () => {
    const n = note(answer({ text: 'events-webhook' }))!
    expect(n).toContain('(chart/templates/events-webhook/deployment.yaml, chart/templates/events-webhook/service.yaml, chart/templates/z-text.yaml, and 2 more)')
    expect(n).not.toContain('a.yaml')
  }, 240000)

  it('FR10082 a call with no text reads no blob, and the text of a manifest is read once per snapshot, not on every call', () => {
    const read = vi.spyOn(EvidenceStore.prototype, 'read')
    try {
      expect(note(answer({ kinds: ['workload'] }))).toContain('(chart/templates/a.yaml, chart/templates/b.yaml, chart/templates/events-webhook/deployment.yaml, and 2 more)')
      expect(read).not.toHaveBeenCalled()
      answer({ text: 'events-webhook' })
      const first = read.mock.calls.length
      answer({ text: 'events-webhook' })
      expect(read.mock.calls.length).toBe(first)
    } finally { read.mockRestore() }
  }, 240000)
})
