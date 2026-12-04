import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// FR10740 to FR10745 #1043: the typed executor rule also reaches a handler that derives from an abstract generic base and overrides Handle, is not blocked by a pipeline behaviour for the same request, and a call made inside a lambda dispatches.
const CS = `using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
namespace Acme;
public interface IQuery<TResult> { }
public interface IQueryHandler<in TQuery, TResult> where TQuery : IQuery<TResult> { Task<TResult> Handle(TQuery q, CancellationToken ct = default); }
public abstract class QueryHandlerBase<TQuery, TResult> : IQueryHandler<TQuery, TResult> where TQuery : IQuery<TResult>
{
    public abstract Task<TResult> Handle(TQuery q, CancellationToken ct = default);
}
public interface IQueryExecutor { Task<TResult> ExecuteAsync<TResult>(IQuery<TResult> q, CancellationToken ct); }
public class TxContext { public IServiceProvider ServiceProvider { get; } = null!; }
public static class TxContextExtensions
{
    public static Task<TResult> ExecuteQueryAsync<TResult>(this TxContext c, IQuery<TResult> q, CancellationToken ct = default)
        => ((IQueryExecutor)c.ServiceProvider.GetService(typeof(IQueryExecutor))!).ExecuteAsync(q, ct);
}
public delegate Task<T> NextStep<T>();
public interface IBehavior<TRequest, TResponse> { Task<TResponse> Handle(TRequest request, NextStep<TResponse> next, CancellationToken ct); }
public sealed class ListOrdersValidator : IBehavior<ListOrdersQuery, List<string>>
{
    public Task<List<string>> Handle(ListOrdersQuery request, NextStep<List<string>> next, CancellationToken ct) => next();
}
public sealed record ListOrdersQuery(int Limit) : IQuery<List<string>>;
public sealed record ListWidgetsQuery(int Limit) : IQuery<List<string>>;
internal sealed class ListOrdersQueryHandler : QueryHandlerBase<ListOrdersQuery, List<string>>
{
    public override Task<List<string>> Handle(ListOrdersQuery q, CancellationToken ct = default) => Task.FromResult(new List<string>());
}
internal sealed class ListWidgetsQueryHandler : QueryHandlerBase<ListWidgetsQuery, List<string>>
{
    public override Task<List<string>> Handle(ListWidgetsQuery q, CancellationToken ct = default) => Task.FromResult(new List<string>());
}
public sealed record ListGadgetsQuery(int Limit) : IQuery<List<string>>;
internal sealed class FirstGadgetHandler : QueryHandlerBase<ListGadgetsQuery, List<string>>
{
    public override Task<List<string>> Handle(ListGadgetsQuery q, CancellationToken ct = default) => Task.FromResult(new List<string>());
}
internal sealed class SecondGadgetHandler : QueryHandlerBase<ListGadgetsQuery, List<string>>
{
    public override Task<List<string>> Handle(ListGadgetsQuery q, CancellationToken ct = default) => Task.FromResult(new List<string>());
}
public sealed class OrderService
{
    public async Task<List<string>> ListAsync(TxContext c, CancellationToken ct)
    {
        var query = new ListOrdersQuery(10);
        return await c.ExecuteQueryAsync(query, ct);
    }
    public Task<List<string>> Gadgets(TxContext c, CancellationToken ct) => c.ExecuteQueryAsync(new ListGadgetsQuery(1), ct);
    public Func<TxContext, Task<List<string>>> Widgets => async c =>
    {
        var query = new ListWidgetsQuery(10);
        return await c.ExecuteQueryAsync(query, default);
    };
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('FR10740 to FR10745 typed executor shapes', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'Acme/Acme.csproj': PROJECT, 'Acme/Code.cs': CS }))
  }, 240000)
  const method = (cls: string) => {
    const d = tool(dataDir, 'find_symbols', { text: cls, envelope: 'full' }).data as { symbols: Array<{ id: string; qualified_name: string; kind: string }> }
    return d.symbols.find((s) => s.kind === 'method' && s.qualified_name.startsWith(`Acme.${cls}.`))!.id
  }
  const callers = (id: string) =>
    (tool(dataDir, 'get_relationships', { subject_id: id, direction: 'in', types: ['dispatches_to'], envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)

  it('FR10740 FR10741 FR10743 FR10744 a handler deriving from an abstract generic base reaches its caller although a pipeline behaviour also takes the request', () => {
    expect(callers(method('ListOrdersQueryHandler'))).toContain('Acme.OrderService.ListAsync')
  })

  it('FR10742 a call inside a lambda dispatches too', () => {
    expect(callers(method('ListWidgetsQueryHandler')).length).toBeGreaterThan(0)
  })

  it('FR10744 two real handlers still get no dispatch', () => {
    expect(callers(method('FirstGadgetHandler'))).toEqual([])
    expect(callers(method('SecondGadgetHandler'))).toEqual([])
  })
})
