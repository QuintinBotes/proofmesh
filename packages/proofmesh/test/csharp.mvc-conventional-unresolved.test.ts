import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #539: conventional MapControllerRoute templates give endpoints even when the registering file does not resolve ASP.NET types
// (no build evaluation, so no implicit usings), as in nopCommerce's route providers.
const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'

describe('conventional MVC routes without resolvable registration types (#539)', () => {
  it('each public action of a controller becomes an endpoint under the registered template', async () => {
    const { dataDir } = await indexedRepo({
      'Web/Web.csproj': CSPROJ,
      'Web/RouteProvider.cs': 'public class RouteProvider\n{\n    public void Register(IEndpointRouteBuilder endpointRouteBuilder)\n    {\n        endpointRouteBuilder.MapControllerRoute(name: "Default", pattern: "{controller=Home}/{action=Index}/{id?}");\n    }\n}\n',
      'Web/Controllers.cs': 'using Microsoft.AspNetCore.Mvc;\npublic class HomeController : Controller\n{\n    public string Index() => "h";\n}\npublic class CatalogController : Controller\n{\n    public string Search() => "s";\n}\n',
    })
    const endpoints = withSnapshot(dataDir, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint' order by qualified_name").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name))
    expect(endpoints).toEqual(['ANY Catalog/Search/{id?}', 'ANY Home/Index/{id?}'])
  }, 180000)
})
