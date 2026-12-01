import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #485 #486 #487: a static extension class, and a MediatR request, its handler and the tests that send it.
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
const TEST = `using App;
namespace App.Tests
{
    public class CreateTests { public void Creates() => new Create(1); }
}
`
const PROJECT = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n'

describe('C# MediatR and static classes', () => {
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

  it('#485 a static class is used when one of its members is, and unused when none is', () => {
    const text = JSON.stringify(tool(dataDir, 'find_unused', { kinds: ['class'], envelope: 'full' }).data)
    expect(text).toContain('App.Dead')
    expect(text).not.toContain('App.Extensions')
  })

  it('#486 trace_paths follows the dispatch edge by default', () => {
    const t = tool(dataDir, 'trace_paths', { source_id: ref('Run'), target_id: ref('CreateHandler'), envelope: 'full' })
    expect(JSON.stringify(t.data)).toContain('dispatches_to')
  })

  it('#487 find_tests reaches a handler through its request', () => {
    const t = tool(dataDir, 'find_tests', { subject_ids: [ref('CreateHandler')], envelope: 'full' }).data as { tests: Array<{ name: string }> }
    expect(t.tests.map((x) => x.name)).toContain('Creates')
  })
})
