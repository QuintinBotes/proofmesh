import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

// #993: nopCommerce-style events (IConsumer / IEventPublisher) and plugin conventional routes.
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const FRAMEWORK = `namespace Nop.Services.Events
{
    public interface IConsumer<T> { System.Threading.Tasks.Task HandleEventAsync(T eventMessage); }
}
namespace Nop.Core.Events
{
    public interface IEventPublisher { System.Threading.Tasks.Task PublishAsync<TEvent>(TEvent @event); }
}
namespace Nop.Web.Framework
{
    public static class AreaNames { public const string ADMIN = "Admin"; }
}
`
const PLUGIN = `using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Nop.Core.Events;
using Nop.Services.Events;
using Nop.Web.Framework;
namespace Plug
{
    public class OrderPlacedEvent { }
    public class EventConsumer : IConsumer<OrderPlacedEvent>
    {
        public Task HandleEventAsync(OrderPlacedEvent e) => Task.CompletedTask;
    }
    public class OrderService
    {
        private readonly IEventPublisher _eventPublisher;
        public OrderService(IEventPublisher p) { _eventPublisher = p; }
        public Task Place() => _eventPublisher.PublishAsync(new OrderPlacedEvent());
    }
    [Area(AreaNames.ADMIN)]
    public class XController : Controller
    {
        public IActionResult Configure() => null;
    }
    public class RouteProvider
    {
        public void RegisterRoutes(Microsoft.AspNetCore.Routing.IEndpointRouteBuilder endpointRouteBuilder)
        {
            endpointRouteBuilder.MapControllerRoute("X.Configure", "Plugins/X/Configure", new { controller = "X", action = "Configure", area = AreaNames.ADMIN });
        }
    }
}
`
// A plugin project (plain SDK, no ASP.NET framework reference) reaches the web project through $(SolutionDir), as nopCommerce plugins do.
const WEB_CS = `namespace Nop.Web.Framework
{
    public static class AreaNames { public const string ADMIN = "Admin"; }
    public abstract class BasePluginController : Microsoft.AspNetCore.Mvc.Controller { }
}
`
const PLUGIN_CS = `using Microsoft.AspNetCore.Mvc;
using Nop.Web.Framework;
namespace Plug
{
    [Area(AreaNames.ADMIN)]
    public class XController : BasePluginController
    {
        public IActionResult Configure() => null;
    }
    public class RouteProvider
    {
        public void RegisterRoutes(Microsoft.AspNetCore.Routing.IEndpointRouteBuilder endpointRouteBuilder)
        {
            endpointRouteBuilder.MapControllerRoute("X.Configure", "Plugins/X/Configure", new { controller = "X", action = "Configure", area = AreaNames.ADMIN });
        }
    }
}
`
const PLUGIN_PROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="$(SolutionDir)\\Presentation\\Web\\Web.csproj" /></ItemGroup></Project>\n'

describe('nopCommerce events and conventional routes (#993)', () => {
  it('FR10290 FR10291 an event publish reaches the consumer class and HandleEventAsync', async () => {
    const { dataDir } = await indexedRepo({
      'Plug/Plug.csproj': CSPROJ,
      'Plug/Framework.cs': FRAMEWORK,
      'Plug/Code.cs': PLUGIN,
    })
    const inbound = (name: string) => (tool(dataDir, 'get_relationships', { subject_id: { name, path: 'Plug/Code.cs' }, direction: 'in', types: ['dispatches_to'], envelope: 'full' }).data as { relationships: Array<{ other: { qualified_name: string } }> }).relationships.map((r) => r.other.qualified_name)
    expect(inbound('EventConsumer')).toContain('Plug.OrderService.Place')
    expect(inbound('HandleEventAsync')).toContain('Plug.OrderService.Place')
  }, 240000)

  it('FR10292 a conventional route in a plugin whose web project is named by $(SolutionDir) exposes the action', async () => {
    const { dataDir } = await indexedRepo({
      'src/App.sln': '',
      'src/Presentation/Web/Web.csproj': CSPROJ,
      'src/Presentation/Web/Framework.cs': WEB_CS,
      'src/Plugins/Plug/Plug.csproj': PLUGIN_PROJ,
      'src/Plugins/Plug/Code.cs': PLUGIN_CS,
    })
    const endpoints = withSnapshot(dataDir, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint'").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name))
    expect(endpoints).toContain('ANY Plugins/X/Configure')
  }, 240000)

  it('FR10293 the C# adapter is 0.1.22 or later', () => {
    const v = /const string AdapterVersion = "([\d.]+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(1022)
  })
})
