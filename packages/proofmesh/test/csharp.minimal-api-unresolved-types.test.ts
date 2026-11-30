import { describe, expect, it } from 'vitest'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

// #522: minimal API endpoints are read even when Microsoft.AspNetCore types do not resolve (no build evaluation, no restore).
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const API = `public static class OrdersApi
{
    public static RouteGroupBuilder MapOrdersApi(this IEndpointRouteBuilder app)
    {
        var api = app.MapGroup("api/orders").HasApiVersion(1.0);
        api.MapPut("/cancel", CancelOrderAsync);
        api.MapGet("{orderId:int}", GetOrderAsync);
        return api;
    }
    public static string CancelOrderAsync() => "x";
    public static string GetOrderAsync(int orderId) => "y";
}
`

describe('ASP.NET minimal APIs without resolvable ASP.NET types (#522)', () => {
  it('exposes each MapX route under its MapGroup prefix', async () => {
    const { dataDir } = await indexedRepo({ 'Api/Api.csproj': CSPROJ, 'Api/OrdersApi.cs': API })
    const endpoints = withSnapshot(dataDir, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint' order by qualified_name").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name))
    expect(endpoints).toEqual(['GET api/orders/{orderId:int}', 'PUT api/orders/cancel'])
  }, 180000)

  it('find_entry_points says why when it finds no endpoint', async () => {
    const { dataDir } = await indexedRepo({
      'Web/Web.csproj': CSPROJ,
      'Web/HomeController.cs': 'using Microsoft.AspNetCore.Mvc;\npublic class HomeController : Controller\n{\n    public IActionResult Index() => View();\n}\n',
    })
    const env = tool(dataDir, 'find_entry_points', {})
    expect((env.data as { totals: { endpoint: number } }).totals.endpoint).toBe(0)
    expect(env.limitations.join('\n')).toMatch(/controller actions were found whose route is not known/)
  }, 180000)
})
