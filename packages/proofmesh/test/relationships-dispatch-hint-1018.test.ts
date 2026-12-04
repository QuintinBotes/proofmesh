// #1018: a handler is reached by dispatches_to, which the default inbound types do not list; the answer says how many and which types list them.
import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

const CS = `using System.Threading;
using System.Threading.Tasks;
using MediatR;
namespace MediatR
{
    public interface IRequest<out T> { }
    public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { Task<TResponse> Handle(TRequest request, CancellationToken token); }
    public interface ISender { Task<T> Send<T>(IRequest<T> request, CancellationToken token = default); }
}
namespace App
{
    public record Create(int Id) : IRequest<int>;
    public class CreateHandler : IRequestHandler<Create, int>
    {
        public Task<int> Handle(Create request, CancellationToken token) => Task.FromResult(request.Id);
    }
    public static class Endpoint
    {
        public static Task<int> Run(ISender sender, Create command) => sender.Send(command);
    }
    public static class Extensions { public static int Twice(this int n) => n * 2; }
    public static class Dead { public static int Never() => 0; }
    public static class Entry { public static int Go() => 4.Twice(); }
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('FR10520 FR10521 inbound get_relationships names the call-like edges its types leave out (#1018)', () => {
  it('FR10520 calls into a MediatR handler is empty and says the dispatches_to edges and the types that list them; FR10521 asking for them lists them and drops the note', async () => {
    const { dataDir } = await indexedRepo({ 'App/App.csproj': PROJECT, 'App/Code.cs': CS })
    const subject_id = { name: 'CreateHandler.Handle', path: 'App/Code.cs' }
    const dflt = tool(dataDir, 'get_relationships', { subject_id, direction: 'in', envelope: 'full' })
    expect(dflt.limitations.join(' ')).toMatch(/1 more inbound dispatches_to, handles, consumes edge reaches this symbol.*pass types \["calls", "dispatches_to", "handles", "consumes"\]/)
    const all = tool(dataDir, 'get_relationships', { subject_id, direction: 'in', types: ['calls', 'dispatches_to', 'handles', 'consumes'], envelope: 'full' })
    expect(JSON.stringify(all.data.relationships)).toContain('dispatches_to')
    expect(all.limitations.join(' ')).not.toMatch(/more inbound/)
  }, 240000)
})
