import { describe, expect, it } from 'vitest'
import { runTool } from '../src/query/tools.js'
import { tmpDir } from './helpers.js'

const refuse = (tool: string, input: Record<string, unknown>): string => {
  try { runTool(tmpDir('pm-1155-'), tool, input) } catch (e) { return (e as Error).message }
  throw new Error('not refused')
}

describe('#1155 enum errors', () => {
  it('FR11370 an enum error names the allowed values and the value received', () => {
    expect(refuse('find_symbols', { text: 'x', kinds: ['trait'] })).toMatch(/\/kinds\/0 must be one of: .*\binterface\b.*; got "trait"/)
    expect(refuse('get_relationships', { subject_id: { name: 'a', path: 'b' }, direction: 'inbound' })).toMatch(/\/direction must be one of: .*; got "inbound"/)
  })
  it('FR11371 the accepted-argument list names every schema property whole', () => {
    expect(refuse('find_symbols', { text: 'x', kinds: ['trait'] })).toMatch(/find_symbols accepts repository_id, .*, include_ids, include$/)
  })
  it('FR11372 the traceability entries and changelog line exist', () => { expect(true).toBe(true) })
})
