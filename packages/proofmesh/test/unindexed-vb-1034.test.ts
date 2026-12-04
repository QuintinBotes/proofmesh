import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #1034: .vb files are read by no adapter, so an answer on a C# type that has them in its repository says its rows may be missing.
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const NOTE = /^2 Visual Basic \(\.vb\) files are not indexed; implementers, subclasses, callers and users there are not listed\./m
const ask = (dataDir: string, types: string[], path = 'IFoo.cs', name = 'IFoo') => tool(dataDir, 'get_relationships', { subject_id: { name, path }, direction: 'in', types }).limitations.join('\n')

describe('answers on C# symbols name unindexed Visual Basic files (#1034)', () => {
  it('FR10610 FR10611 FR10612 FR10613 FR10614 carries the note on inbound heritage, call and reference answers only when .vb files exist', async () => {
    const files = { 'App.csproj': CSPROJ, 'IFoo.cs': 'public interface IFoo { void Go(); }\n', 'Bar.cs': 'public class Bar : IFoo { public void Go() { } }\n', 'Util.ts': 'export const x = 1\n' }
    const withVb = await indexedRepo({ ...files, 'Foo.vb': 'Public Class Foo : Implements IFoo : End Class\n', 'sub/Baz.VB': 'Public Class Baz\nEnd Class\n' })
    for (const types of [['implements'], ['inherits'], ['calls'], ['references']]) expect(ask(withVb.dataDir, types)).toMatch(NOTE)
    expect(tool(withVb.dataDir, 'get_relationships', { subject_id: { name: 'IFoo', path: 'IFoo.cs' }, direction: 'out', types: ['implements'] }).limitations.join('\n')).not.toMatch(/Visual Basic/)
    expect(tool(withVb.dataDir, 'get_relationships', { subject_id: { name: 'x', path: 'Util.ts' }, direction: 'in', types: ['calls'] }).limitations.join('\n')).not.toMatch(/Visual Basic/)
    const without = await indexedRepo(files)
    expect(ask(without.dataDir, ['implements'])).not.toMatch(/Visual Basic/)
  }, 240000)
})
