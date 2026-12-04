import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// FR10690 to FR10696 #1043: a call that passes a concrete Q to an IX<TResult> parameter reaches the one handler of Q, whatever the executor is called.
const CS = `using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
namespace Shop;
public interface IQuery<TResult> { }
public interface IQueryHandler<in TQuery, TResult> where TQuery : IQuery<TResult> { Task<TResult> Handle(TQuery q, CancellationToken ct); }
public interface IQueryExecutor { Task<TResult> ExecuteAsync<TResult>(IQuery<TResult> q, CancellationToken ct); }
public class TxContext { public System.IServiceProvider ServiceProvider { get; } = null!; }
public static class TxContextExtensions
{
    public static Task<TResult> ExecuteQueryAsync<TResult>(this TxContext c, IQuery<TResult> q, CancellationToken ct = default)
        => ((IQueryExecutor)c.ServiceProvider.GetService(typeof(IQueryExecutor))!).ExecuteAsync(q, ct);
}
public sealed record GetWidgetsQuery(int Limit) : IQuery<List<string>>;
public sealed record GetTwiceQuery(int Limit) : IQuery<int>;
public sealed record GetNobodyQuery(int Limit) : IQuery<int>;
internal sealed class GetWidgetsQueryHandler : IQueryHandler<GetWidgetsQuery, List<string>>
{
    public Task<List<string>> Handle(GetWidgetsQuery q, CancellationToken ct) => Task.FromResult(new List<string>());
}
internal sealed class FirstTwiceExecutor : IQueryHandler<GetTwiceQuery, int> { public Task<int> Handle(GetTwiceQuery q, CancellationToken ct) => Task.FromResult(1); }
internal sealed class SecondTwiceExecutor : IQueryHandler<GetTwiceQuery, int> { public Task<int> Handle(GetTwiceQuery q, CancellationToken ct) => Task.FromResult(2); }
public sealed class WidgetService
{
    public async Task<List<string>> ListAsync(TxContext c, CancellationToken ct) => await c.ExecuteQueryAsync(new GetWidgetsQuery(10), ct);
    public Task<int> Twice(TxContext c, CancellationToken ct) => c.ExecuteQueryAsync(new GetTwiceQuery(1), ct);
    public Task<int> Nobody(TxContext c, CancellationToken ct) => c.ExecuteQueryAsync(new GetNobodyQuery(1), ct);
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('FR10690 to FR10696 typed executors', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'Shop/Shop.csproj': PROJECT, 'Shop/Code.cs': CS }))
  }, 240000)
  const method = (cls: string) => {
    const d = tool(dataDir, 'find_symbols', { text: cls, envelope: 'full' }).data as { symbols: Array<{ id: string; qualified_name: string; kind: string }> }
    return d.symbols.find((s) => s.kind === 'method' && s.qualified_name.startsWith(`Shop.${cls}.`))!.id
  }
  const callers = (id: string) =>
    (tool(dataDir, 'get_relationships', { subject_id: id, direction: 'in', types: ['dispatches_to'], envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)

  it('FR10690 FR10691 FR10692 FR10695 a call passing the concrete query to an IQuery<T> parameter dispatches to the one handler', () => {
    expect(callers(method('GetWidgetsQueryHandler'))).toContain('Shop.WidgetService.ListAsync')
  })

  it('FR10693 FR10694 a query with two handlers, or none, gets no dispatch', () => {
    expect(callers(method('FirstTwiceExecutor'))).toEqual([])
    expect(callers(method('SecondTwiceExecutor'))).toEqual([])
  })
})
