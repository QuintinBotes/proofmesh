import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// FR11114 to FR11118 (#1124): a mediator dispatch also lands on the base Handle its handler's override fills (FR10754). Reached upward from another
// handler's override, that is a dispatch of another request, so it adds no caller or test to the impact or tests of the override.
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
    public sealed record ListWidgetsQuery(int Limit) : IQuery<List<string>>;
    internal sealed class ListOrdersQueryHandler : QueryHandlerBase<ListOrdersQuery, List<string>>
    {
        public override Task<List<string>> Handle(ListOrdersQuery q, CancellationToken ct = default) => Task.FromResult(new List<string>());
    }
    internal sealed class ListWidgetsQueryHandler : QueryHandlerBase<ListWidgetsQuery, List<string>>
    {
        public override Task<List<string>> Handle(ListWidgetsQuery q, CancellationToken ct = default) => Task.FromResult(new List<string>());
    }
    public sealed class OrderService
    {
        public Task<List<string>> ListAsync(IQueryExecutor e, CancellationToken ct) => e.Run(new ListOrdersQuery(10), ct);
    }
    public sealed class WidgetService
    {
        public Task<List<string>> ListAsync(IQueryExecutor e, CancellationToken ct) => e.Run(new ListWidgetsQuery(10), ct);
    }
}
`
const TESTS = `using System.Threading;
using System.Threading.Tasks;
namespace Acme.Tests
{
    public sealed class OrderQueryTests
    {
        public Task Lists(Acme.IQueryExecutor e) => e.Run(new Acme.ListOrdersQuery(1), CancellationToken.None);
    }
    public sealed class WidgetQueryTests
    {
        public Task Lists(Acme.IQueryExecutor e) => e.Run(new Acme.ListWidgetsQuery(1), CancellationToken.None);
    }
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'
const TEST_PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include="../Acme/Acme.csproj" />\n  </ItemGroup>\n</Project>\n'

describe('FR11114 to FR11117 a dispatch on the base Handle is not a caller of a sibling override', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'Acme/Acme.csproj': PROJECT, 'Acme/Code.cs': CS, 'Acme.Tests/Acme.Tests.csproj': TEST_PROJECT, 'Acme.Tests/QueryTests.cs': TESTS }))
  }, 240000)
  const handle = (cls: string) => {
    const d = tool(dataDir, 'find_symbols', { text: cls, envelope: 'full' }).data as { symbols: Array<{ id: string; qualified_name: string; kind: string }> }
    return d.symbols.find((s) => s.kind === 'method' && s.qualified_name === `Acme.${cls}.Handle`)!.id
  }
  const impact = (cls: string) => (tool(dataDir, 'analyze_impact', { subject_ids: [handle(cls)], limits: { max_depth: 1 }, envelope: 'full' }).data as { dependents: Array<{ qualified_name: string }> }).dependents.map((d) => d.qualified_name)

  it('FR11114 the base Handle still has every dispatch, as FR10754 keeps it', () => {
    const base = (tool(dataDir, 'find_symbols', { text: 'QueryHandlerBase', envelope: 'full' }).data as { symbols: Array<{ id: string; kind: string }> }).symbols.find((s) => s.kind === 'method')!.id
    const callers = (tool(dataDir, 'get_relationships', { subject_id: base, direction: 'in', types: ['dispatches_to'], envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)
    expect(callers).toEqual(expect.arrayContaining(['Acme.OrderService.ListAsync', 'Acme.WidgetService.ListAsync']))
  })

  it('FR11115 the impact of one handler override lists the callers of its own request only', () => {
    expect(impact('ListOrdersQueryHandler')).toContain('Acme.OrderService.ListAsync')
    expect(impact('ListOrdersQueryHandler')).not.toContain('Acme.WidgetService.ListAsync')
    expect(impact('ListWidgetsQueryHandler')).toContain('Acme.WidgetService.ListAsync')
    expect(impact('ListWidgetsQueryHandler')).not.toContain('Acme.OrderService.ListAsync')
  })

  it('FR11117 inbound calls and dispatches of one handler override name the senders of its own request only', () => {
    const rows = JSON.stringify(tool(dataDir, 'get_relationships', { subject_id: handle('ListOrdersQueryHandler'), direction: 'in', types: ['calls', 'dispatches_to'], envelope: 'full' }).data)
    expect(rows).toContain('Acme.OrderService.ListAsync')
    expect(rows).not.toContain('Acme.WidgetService.ListAsync')
  })

  it('FR11116 the tests of one handler override are those that send its own request', () => {
    const tests = JSON.stringify(tool(dataDir, 'find_tests', { subject_ids: [handle('ListOrdersQueryHandler')], envelope: 'full' }).data)
    expect(tests).toContain('OrderQueryTests')
    expect(tests).not.toContain('WidgetQueryTests')
  })
})
