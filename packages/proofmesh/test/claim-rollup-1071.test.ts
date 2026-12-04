import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #1071: a relationship claim whose subject is a class rolls up the class's members. FR10834 is the traceability entry and changelog line of FR10830 to FR10833.
const files: Record<string, string> = {
  'src/Acme.Core/Acme.Core.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
  'src/Acme.Core/IWidgetGateway.cs': `namespace Acme.Core;
public interface IWidgetGateway { void Send(string widget); }
public sealed class WidgetGateway : IWidgetGateway { public void Send(string widget) { } }
public sealed class WidgetSender
{
    private readonly IWidgetGateway _gateway;
    public WidgetSender(IWidgetGateway gateway) { _gateway = gateway; }
    public void Dispatch(string widget) { _gateway.Send(widget); }
}
public sealed class Idle { public void Nothing() { } }
`,
}
const repo = indexedRepo(files)
const P = 'src/Acme.Core/IWidgetGateway.cs'
const claim = async (source: string, target: string, relationship = 'calls') => {
  const { dataDir } = await repo
  return tool(dataDir, 'verify_claim', { claim: { statement: 'x', proposition: { type: 'relationship', source: { name: source, path: P }, relationship, target: { name: target, path: P } } } }) as any
}

describe('FR10830 FR10831 FR10832 FR10833 a relationship claim about a class rolls up its members', () => {
  it('FR10830 a class whose member calls the target is supported, with the call site as evidence', async () => {
    const env = await claim('WidgetSender', 'IWidgetGateway.Send')
    expect(env.data.verdict).toBe('supported')
    expect(env.data.dependencies.assertions).toHaveLength(1)
    expect(env.data.dependencies.evidence.length).toBeGreaterThan(0)
  })

  it('FR10831 a class target is satisfied by a call to one of its members', async () => {
    expect((await claim('WidgetSender.Dispatch', 'IWidgetGateway')).data.verdict).toBe('supported')
  })

  it('FR10832 a class none of whose members calls the target is still refuted', async () => {
    expect((await claim('Idle', 'IWidgetGateway.Send')).data.verdict).toBe('refuted')
  })

  it('FR10833 the roll-up is named in the limitations, and a member claim is unchanged', async () => {
    expect((await claim('WidgetSender', 'IWidgetGateway.Send')).limitations.join(' ')).toContain('members')
    expect((await claim('WidgetSender.Dispatch', 'IWidgetGateway.Send')).data.verdict).toBe('supported')
  })
})
