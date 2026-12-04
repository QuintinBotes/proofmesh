import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
const API = `public static class CatalogApi
{
    public static IEndpointRouteBuilder MapCatalogApi(this IEndpointRouteBuilder app)
    {
        var vApi = app.NewVersionedApi("Catalog");
        var api = vApi.MapGroup("api/catalog").HasApiVersion(1, 0).HasApiVersion(2, 0);
        var v1 = vApi.MapGroup("api/catalog").HasApiVersion(1, 0);
        var v2 = vApi.MapGroup("api/catalog").HasApiVersion(2, 0);
        v1.MapGet("/items", GetAllItemsV1);
        v2.MapGet("/items", GetAllItems);
        api.MapGet("/items/by", GetItemsByIds);
        return app;
    }
    public static string GetAllItemsV1() => "1";
    public static string GetAllItems() => "2";
    public static string GetItemsByIds() => "3";
}
`

describe('#994 versioned minimal API groups', () => {
  it('FR10356 FR10357 FR10358 the same verb and path under other API versions are other endpoints; a route of several versions is one', async () => {
    const { dataDir } = await indexedRepo({ 'Api/Api.csproj': CSPROJ, 'Api/CatalogApi.cs': API })
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select s.qualified_name as name, t.name as handler from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'exposes' and s.kind = 'endpoint' order by s.qualified_name").all() as Array<{ name: string; handler: string }>
      expect(rows.map((r) => [r.name, r.handler])).toEqual([
        ['GET api/catalog/items', 'GetAllItemsV1'],
        ['GET api/catalog/items (v2.0)', 'GetAllItems'],
        ['GET api/catalog/items/by', 'GetItemsByIds'],
      ])
    })
  }, 240000)
})
