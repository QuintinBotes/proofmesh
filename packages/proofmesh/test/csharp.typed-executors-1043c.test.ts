import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// FR10750 to FR10755 #1043: a handler that a recognised bus rule (a handler interface derived from MediatR's) already registered, and whose abstract base declares Handle, is reached at its own override, not only at the base's Handle.
const CS = `using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
namespace MediatR
{
    public interface IRequest<out TResponse> { }
    public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { Task<TResponse> Handle(TRequest request, CancellationToken ct); }
}
namespace Acme
{
    public interface IQuery<TResult> : MediatR.IRequest<TResult> { }
    public interface IQueryHandler<in TQuery, TResult> : MediatR.IRequestHandler<TQuery, TResult> where TQuery : IQuery<TResult> { }
    public abstract class QueryHandlerBase<TQuery, TResult> : IQueryHandler<TQuery, TResult> where TQuery : IQuery<TResult>
    {
        public abstract Task<TResult> Handle(TQuery q, CancellationToken ct = default);
    }
    public interface IQueryExecutor { Task<TResult> ExecuteAsync<TResult>(IQuery<TResult> q, CancellationToken ct); }
    public static class ExecutorExtensions
    {
        public static Task<TResult> Run<TResult>(this IQueryExecutor e, IQuery<TResult> q, CancellationToken ct = default) => e.ExecuteAsync(q, ct);
    }
    public sealed record ListOrdersQuery(int Limit) : IQuery<List<string>>;
    internal sealed class ListOrdersQueryHandler : QueryHandlerBase<ListOrdersQuery, List<string>>
    {
        public override Task<List<string>> Handle(ListOrdersQuery q, CancellationToken ct = default) => Task.FromResult(new List<string>());
    }
    public sealed class OrderService
    {
        public Task<List<string>> ListAsync(IQueryExecutor e, CancellationToken ct) => e.Run(new ListOrdersQuery(10), ct);
    }
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('FR10750 to FR10755 handler override reached through a recognised bus rule', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'Acme/Acme.csproj': PROJECT, 'Acme/Code.cs': CS }))
  }, 240000)
  const handle = () => {
    const d = tool(dataDir, 'find_symbols', { text: 'ListOrdersQueryHandler', envelope: 'full' }).data as { symbols: Array<{ id: string; qualified_name: string; kind: string }> }
    return d.symbols.find((s) => s.kind === 'method' && s.qualified_name.startsWith('Acme.ListOrdersQueryHandler.'))!.id
  }

  it('FR10750 FR10751 FR10752 the caller dispatches to the handler override', () => {
    const r = (tool(dataDir, 'get_relationships', { subject_id: handle(), direction: 'in', types: ['dispatches_to'], envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships
    expect(r.map((x) => x.other.qualified_name)).toContain('Acme.OrderService.ListAsync')
  })

  it('FR10753 FR10754 impact of the override lists the caller', () => {
    const d = JSON.stringify(tool(dataDir, 'analyze_impact', { subject_ids: [handle()], envelope: 'full' }).data)
    expect(d).toContain('Acme.OrderService.ListAsync')
  })
})
