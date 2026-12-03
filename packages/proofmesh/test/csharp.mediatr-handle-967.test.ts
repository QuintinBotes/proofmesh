import fs from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool } from './helpers.js'

// #967: a MediatR dispatch lands on the handler's Handle method as well as on its class.
const CS = `using System.Threading;
using System.Threading.Tasks;
using MediatR;
namespace MediatR
{
    public interface IRequest<out T> { }
    public interface INotification { }
    public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { Task<TResponse> Handle(TRequest request, CancellationToken token); }
    public interface INotificationHandler<in TNotification> where TNotification : INotification { Task Handle(TNotification notification, CancellationToken token); }
    public interface ISender { Task<T> Send<T>(IRequest<T> request, CancellationToken token = default); }
    public interface IPublisher { Task Publish<T>(T notification, CancellationToken token = default) where T : INotification; }
}
namespace App
{
    public record CreateItem(string Title) : IRequest<int>;
    public record ItemCreated(int Id) : INotification;
    public class CreateItemHandler : IRequestHandler<CreateItem, int>
    {
        public Task<int> Handle(CreateItem request, CancellationToken ct) => Task.FromResult(1);
    }
    public class AuditHandler : INotificationHandler<ItemCreated>
    {
        public Task Handle(ItemCreated notification, CancellationToken ct) => Task.CompletedTask;
    }
    public record RenameItem(string Name) : IRequest<int>;
    public abstract class BaseHandler<T> : IRequestHandler<T, int> where T : IRequest<int>
    {
        public Task<int> Handle(T request, CancellationToken ct) => Task.FromResult(2);
    }
    public class RenameHandler : BaseHandler<RenameItem> { }
    public static class Endpoints
    {
        public static Task<int> Rename(ISender sender, RenameItem command) => sender.Send(command);
        public static Task<int> Create(ISender sender, CreateItem command) => sender.Send(command);
        public static Task Announce(IPublisher publisher, ItemCreated e) => publisher.Publish(e);
    }
}
`
const TEST = `using App;
using System.Threading.Tasks;
namespace App.Tests
{
    public class CreateTests { public Task Creates() => Endpoints.Create(null, new CreateItem("a")); }
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('FR10030 to FR10033 MediatR dispatch reaches Handle', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'App/App.csproj': PROJECT,
      'App/Code.cs': CS,
      'App.Tests/App.Tests.csproj': PROJECT.replace('</Project>', '  <ItemGroup>\n    <ProjectReference Include="../App/App.csproj" />\n  </ItemGroup>\n</Project>'),
      'App.Tests/CreateTests.cs': TEST,
    }))
  }, 240000)
  const ref = (name: string) => ({ name, path: 'App/Code.cs' })
  const inbound = (subject: unknown) => (tool(dataDir, 'get_relationships', { subject_id: subject, direction: 'in', types: ['dispatches_to'], envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)
  // Both handlers name their method Handle, so the class prefix tells them apart.
  const handle = (cls: string) => {
    const d = tool(dataDir, 'find_symbols', { text: 'Handle', envelope: 'full' }).data as { symbols: Array<{ id: string; qualified_name: string }> }
    return d.symbols.find((s) => new RegExp(`\\b${cls}(<[^>]*>)?\\.Handle`).test(s.qualified_name))!.id
  }

  it('FR10030 inbound dispatches_to on each Handle lists the sender, and the class keeps its edge', () => {
    expect(inbound(handle('CreateItemHandler'))).toContain('App.Endpoints.Create')
    expect(inbound(handle('AuditHandler'))).toContain('App.Endpoints.Announce')
    expect(inbound(ref('CreateItemHandler'))).toContain('App.Endpoints.Create')
  })

  it('FR10030 a Handle inherited from a generic base class is reached at its declaration', () => {
    expect(inbound(handle('BaseHandler'))).toContain('App.Endpoints.Rename')
  })

  it('FR10031 trace_paths reaches Handle, and still reaches the class', () => {
    expect(JSON.stringify(tool(dataDir, 'trace_paths', { source_id: ref('Create'), target_id: handle('CreateItemHandler'), envelope: 'full' }).data)).toContain('dispatches_to')
    expect(JSON.stringify(tool(dataDir, 'trace_paths', { source_id: ref('Create'), target_id: ref('CreateItemHandler'), envelope: 'full' }).data)).toContain('dispatches_to')
  })

  it('FR10032 FR10033 the docs say stream handlers are not read, and the adapter is 0.1.21 or later', () => {
    expect(fs.readFileSync(`${ROOT}/docs/proofmesh/languages.md`, 'utf8')).toContain('stream handlers are not read')
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1021)
  })

  it('FR10034 find_tests on Handle finds the test that sends the request', () => {
    const t = tool(dataDir, 'find_tests', { subject_ids: [handle('CreateItemHandler')], envelope: 'full' }).data as { tests: Array<{ name: string }> }
    expect(t.tests.map((x) => x.name)).toContain('Creates')
  })
})
