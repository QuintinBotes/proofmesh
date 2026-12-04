import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #1072: a class that declares an endpoint is reached by the framework, not unused and not reachable only by a test. FR10839 is the traceability entry and changelog line of FR10835 to FR10838.
const csproj = (refs = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>${refs}</Project>`
// Minimal MVC stand-ins, so the repository needs no framework reference.
const MVC = `using System;
namespace Microsoft.AspNetCore.Mvc
{
    public class ControllerAttribute : Attribute { }
    public class ApiControllerAttribute : Attribute { }
    public class RouteAttribute : Attribute { public RouteAttribute(string template) { } }
    public class HttpGetAttribute : Attribute { public HttpGetAttribute(string template) { } }
    public class HttpPostAttribute : Attribute { public HttpPostAttribute(string template) { } }
    public interface IActionResult { }
    [Controller] public abstract class ControllerBase { public IActionResult Ok() => null!; }
}
`
const files: Record<string, string> = {
  'src/Acme.Web/Mvc.cs': MVC,
  'Directory.Build.props': '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>',
  'src/Acme.Web/Acme.Web.csproj': csproj(),
  'src/Acme.Web/OrdersController.cs': `using Microsoft.AspNetCore.Mvc;
namespace Acme.Web;
public sealed class Sender { public void Dispatch(string w) { } }
[ApiController] [Route("api/orders")]
public sealed class OrdersController : ControllerBase
{
    private readonly Sender _sender;
    public OrdersController(Sender sender) { _sender = sender; }
    [HttpPost("send")] public IActionResult Send() { _sender.Dispatch("w"); return Ok(); }
}
[ApiController] [Route("api/invoices")]
public sealed class InvoicesController : ControllerBase
{
    [HttpGet("list")] public IActionResult List() { return Ok(); }
}
public sealed class Helper { }
public sealed class Dead { public void Nothing() { } }
`,
  'tests/Acme.Tests/Acme.Tests.csproj': csproj('<ItemGroup><ProjectReference Include="..\\..\\src\\Acme.Web\\Acme.Web.csproj" /></ItemGroup>'),
  'tests/Acme.Tests/OrdersControllerTests.cs': 'using Acme.Web;\nnamespace Acme.Tests;\npublic class OrdersControllerTests { public void Send_Works() { var c = new OrdersController(new Sender()); c.Send(); new Helper(); } }\n',
  'api/src/items.controller.ts': "import { Controller, Get } from '@nestjs/common'\n@Controller('items')\nexport class ItemsController {\n  @Get()\n  list(): string[] { return [] }\n}\nexport class Orphan { go() {} }\n",
  'shop/src/main/java/shop/OrderController.java': 'package shop;\nimport org.springframework.web.bind.annotation.*;\n@RestController @RequestMapping("/orders")\nclass OrderController {\n  @GetMapping("/all") String all() { return ""; }\n}\nclass Plain { void x() { } }\n',
}
const repo = indexedRepo(files)
const rows = async () => {
  const { dataDir } = await repo
  return (tool(dataDir, 'find_unused', { kinds: ['class'], top_level_only: false }).data.symbols as Array<{ name: string; group: string; by?: string }>).map((r) => `${r.name}:${r.group}${r.by ? ':' + r.by : ''}`).sort()
}

describe('FR10835 FR10836 FR10837 FR10838 FR10839 a class that declares an endpoint is framework-reachable', () => {
  it('FR10835 an ASP.NET controller with endpoints is reached by the framework, with or without a test constructing it', async () => {
    const r = await rows()
    expect(r).toContain('Dead:unused')
    expect(r).toContain('OrdersController:reachable_only_by:framework')
    expect(r).toContain('InvoicesController:reachable_only_by:framework')
  })

  it('FR10836 a NestJS controller is framework-reachable and a class without routes is not', async () => {
    const r = await rows()
    expect(r).toContain('ItemsController:reachable_only_by:framework')
    expect(r).toContain('Orphan:unused')
  })

  it('FR10837 a Spring controller is framework-reachable and a class without routes is not', async () => {
    const r = await rows()
    expect(r).toContain('OrderController:reachable_only_by:framework')
    expect(r).toContain('Plain:unused')
  })

  it('FR10838 a class with a test user and no framework edge is still reachable only by tests', async () => {
    const r = await rows()
    expect(r.filter((x) => x.startsWith('Helper:'))).toEqual(['Helper:reachable_only_by:test'])
  })
})
