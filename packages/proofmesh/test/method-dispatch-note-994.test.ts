import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #994: a method-level answer on an interface member carries the same note as the interface-level one when an implementer in a project
// that does not reference the interface's project is not bound.
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const NOTE = /unresolved implements or inherits site.* could not be bound to it/

describe('method-level answers flag implementers that could not be bound (#994)', () => {
  it('FR10300 FR10301 FR10302 get_relationships on an interface method carries the interface-level note, and none without an unbound implementer', async () => {
    const { dataDir } = await indexedRepo({
      'Core/Core.csproj': CSPROJ,
      'Core/IShip.cs': 'namespace Core { public interface IShip { void Go(); } public interface IOther { void Stop(); } }\n',
      'Plugin/Plugin.csproj': CSPROJ,
      'Plugin/Ups.cs': 'using Core;\nnamespace Plugin { public class Ups : IShip { public void Go() { } } }\n',
    })
    const ask = (name: string, path: string) => tool(dataDir, 'get_relationships', { subject_id: { name, path }, direction: 'in', types: ['implements', 'overrides'] })
    expect(ask('IShip', 'Core/IShip.cs').limitations.join('\n')).toMatch(NOTE)
    expect(ask('Go', 'Core/IShip.cs').limitations.join('\n')).toMatch(NOTE)
    expect(ask('Stop', 'Core/IShip.cs').limitations.join('\n')).not.toMatch(NOTE)
  }, 240000)
})
