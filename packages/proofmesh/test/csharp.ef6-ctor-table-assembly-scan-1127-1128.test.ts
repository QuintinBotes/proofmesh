// FR11137 and FR11139: the entries and the changelog line.
// #1127 and #1128 from synthetic repros (C# adapter, no build evaluation): an EF6 ToTable name built from a constructor argument, and classes registered by an assembly scan.
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

const proj = (refs = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>${refs}</Project>\n`
const FILES = {
  'Lib/Lib.csproj': proj(),
  'Lib/Ef.cs': [
    'namespace System.Data.Entity.ModelConfiguration',
    '{',
    '    public class EntityTypeConfiguration<T> where T : class { protected void ToTable(string name) { } protected void ToTable(string name, string schema) { } }',
    '}',
    'namespace Syn.Lib',
    '{',
    '    using System.Data.Entity.ModelConfiguration;',
    '    public class Widget { public int Id { get; set; } }',
    '    public class Gadget { public int Id { get; set; } }',
    '    public class Gizmo { public int Id { get; set; } }',
    '    public class Doohickey { public int Id { get; set; } }',
    '    internal class WidgetConfig : EntityTypeConfiguration<Widget> { public WidgetConfig(string prefix, string schemaName) { ToTable($"{prefix}Widget", schemaName); } }',
    '    internal class GadgetConfig : EntityTypeConfiguration<Gadget>',
    '    {',
    '        private readonly string _tableName;',
    '        public GadgetConfig(string prefix, string schemaName) { _tableName = $"{prefix}Gadget"; ToTable(_tableName, schemaName); }',
    '    }',
    '    internal class GizmoConfig : EntityTypeConfiguration<Gizmo> { public GizmoConfig(string prefix) { ToTable(prefix + "Gizmo"); } }',
    '    internal class DoohickeyConfig : EntityTypeConfiguration<Doohickey> { public DoohickeyConfig(string prefix) { ToTable(prefix + "Doohickey"); } }',
    '    public class Registrar',
    '    {',
    '        private const string Prefix = "Inventory_";',
    '        public object[] Configure(string schema, string runtime) => [new WidgetConfig(Prefix, schema), new GadgetConfig(prefix: Prefix, schemaName: schema), new GizmoConfig(Prefix), new GizmoConfig("Other_"), new DoohickeyConfig(runtime)];',
    '    }',
    '}',
    '',
  ].join('\n'),
  'Lib/Plugins.cs': [
    'namespace Syn.Lib;',
    'public interface IPlugin { }',
    'public sealed class Marker { }',
    'public sealed class AlphaPlugin : IPlugin { }',
    'public sealed class Orphan { }',
    '',
  ].join('\n'),
  'Other/Other.csproj': proj(),
  'Other/Lonely.cs': 'namespace Syn.Other;\npublic sealed class Lonely { }\npublic static class Everything { public static int Count() => AppDomain.CurrentDomain.GetAssemblies().SelectMany(a => a.GetTypes()).Count(); }\n',
  'Filt/Filt.csproj': proj(),
  'Filt/Things.cs': [
    'namespace MediatR { public interface IRequestHandler<TRequest, TResponse> { } }',
    'namespace Syn.Filt;',
    'public sealed class Marker { }',
    'public interface IJob { }  public interface IJob2 { }  public interface IJob3 { }  public interface IScrut { }',
    'public interface IRepo<T> { }  public class Base { }  public class Ping { }',
    'public sealed class JobOne : IJob { }',
    'public sealed class JobTwo : IJob2 { }',
    'public sealed class JobThree : IJob3 { }',
    'public sealed class RepoA : IRepo<int> { }',
    'public sealed class Child : Base { }',
    'public sealed class ReportBuilder { }',
    'public sealed class ScrutImpl : IScrut { }',
    'public sealed class PingHandler : MediatR.IRequestHandler<Ping, int> { }',
    'public sealed class Bystander { }',
    '',
  ].join('\n'),
  'Wild/Wild.csproj': proj(),
  'Wild/Wild.cs': 'namespace Syn.Wild;\npublic sealed class WildMarker { }\npublic sealed class Wild { }\n',
  'App/Filters.cs': [
    'using System.Reflection;',
    'namespace Syn.App;',
    'public static class Filters',
    '{',
    '    static Assembly A => typeof(Syn.Filt.Marker).Assembly;',
    '    public static object Reads(object services, object cfg) => new object[]',
    '    {',
    '        A.GetTypes().Where(t => typeof(Syn.Filt.IJob).IsAssignableFrom(t)).ToList(),',
    '        A.GetTypes().Where(t => t.IsClass && t.IsAssignableTo(typeof(Syn.Filt.IJob2))).ToList(),',
    '        A.GetTypes().Where(t => t.GetInterfaces().Contains(typeof(Syn.Filt.IJob3))).ToList(),',
    '        A.GetTypes().Where(t => t.GetInterfaces().Any(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(Syn.Filt.IRepo<>))).ToList(),',
    '        A.GetTypes().Where(t => t.IsSubclassOf(typeof(Syn.Filt.Base))).ToList(),',
    '        A.GetTypes().Where(t => t.Name.EndsWith("Builder")).ToList(),',
    '        services.Scan(scan => scan.FromAssemblyOf<Syn.Filt.Marker>().AddClasses(c => c.AssignableTo<Syn.Filt.IScrut>()).AsImplementedInterfaces()),',
    '        services.AddFilt(Assembly.GetAssembly(typeof(Syn.Filt.Marker))!),',
    '        typeof(Syn.Wild.WildMarker).Assembly.GetTypes().Where(t => t.IsPublic).ToList(),',
    '    };',
    '    public static object AddFilt(this object services, params Assembly[] assemblies) { services.RegisterServicesFromAssemblies(assemblies); return services; }',
    '}',
    '',
  ].join('\n'),
  'App/App.csproj': proj('<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /><ProjectReference Include="../Filt/Filt.csproj" /><ProjectReference Include="../Wild/Wild.csproj" /></ItemGroup>'),
  'App/Boot.cs': [
    'using System.Reflection;',
    'namespace Syn.App;',
    'public static class Boot',
    '{',
    '    public static int Scan() => typeof(Syn.Lib.Marker).Assembly.GetTypes().Length;',
    '    public static void Register(params Type[] markers) { }',
    '    public static void Run() => Register(typeof(Syn.Lib.Marker));',
    '}',
    '',
  ].join('\n'),
}

describe('FR11130 to FR11139 EF6 table names from constructor arguments and assembly scans (#1127, #1128)', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo(FILES)) }, 300000)

  it('FR11130 FR11131 a ToTable name built from a constructor parameter, or a field a constructor sets from one, is read when every call site passes the same constant', () => {
    const tables = withSnapshot(dataDir, (db) => db.prepare("select qualified_name from symbol where kind = 'table' order by 1").all()) as Array<{ qualified_name: string }>
    expect(tables.map((t) => t.qualified_name)).toEqual(['Inventory_Gadget', 'Inventory_Widget'])
  })

  it('FR11132 call sites that disagree, or pass a runtime value, keep the table unresolved', () => {
    const open = withSnapshot(dataDir, (db) => db.prepare("select count(*) as n from assertion where type = 'maps_to' and resolution = 'unresolved'").get()) as { n: number }
    expect(open.n).toBe(2)
  })

  it('FR11133 FR11134 a class nothing uses in a scanned project is possibly_used, naming the scan, never unused; a project no scan reads stays unused', () => {
    const rows = tool(dataDir, 'find_unused', { path_prefix: 'Lib' })
    const symbols = rows.data.symbols as Array<{ name: string; group: string }>
    expect(symbols.filter((r) => ['Orphan', 'Registrar'].includes(r.name)).map((r) => r.group)).toEqual(['possibly_used', 'possibly_used'])
    expect(rows.limitations.join(' ')).toMatch(/project that code scans by reflection.*GetTypes\(\) at App\/Boot\.cs/)
    const lonely = tool(dataDir, 'find_unused', { path_prefix: 'Other/Lonely.cs' })
    expect((lonely.data.symbols as Array<{ name: string; group: string }>).find((r) => r.name === 'Lonely')?.group).toBe('unused')
  })

  it('FR11138 a scan filter of a common shape (IsAssignableFrom, IsAssignableTo, GetInterfaces, IsSubclassOf, a name suffix, Scrutor AddClasses, a helper handing an assembly to a handler scan) leaves the other classes of the project unused; an unreadable filter keeps the whole project', () => {
    const groups = (prefix: string) => Object.fromEntries((tool(dataDir, 'find_unused', { path_prefix: prefix }).data.symbols as Array<{ name: string; group: string }>).map((r) => [r.name, r.group]))
    // A class that implements an interface the scan names is already used through that reference, so the matches are read from the scan's own records.
    const matched = withSnapshot(dataDir, (db) => db.prepare("select distinct s.qualified_name from assertion a join symbol s on s.id = a.source_id where a.type = 'registered_as' and json_extract(a.detail, '$.rule') = 'assembly_scan_match' order by 1").pluck().all()) as string[]
    expect(matched).toEqual(['Base', 'JobOne', 'JobThree', 'JobTwo', 'PingHandler', 'RepoA', 'ReportBuilder', 'ScrutImpl', 'Child'].map((n) => `Syn.Filt.${n}`).sort())
    expect(groups('Filt/Things.cs').Bystander).toBe('unused')
    expect(groups('Wild/Wild.cs').Wild).toBe('possibly_used')
  })

  it('FR11135 verify_claim does not support unused for a class a scan may register, and states a scan whose assembly it cannot read', () => {
    const claim = (name: string, path: string) => tool(dataDir, 'verify_claim', { claim: { statement: `${name} is unused.`, proposition: { type: 'unused', target: { name, path } } } }) as any
    expect(claim('Orphan', 'Lib/Plugins.cs').data.verdict).toBe('inconclusive')
    const lonely = claim('Lonely', 'Other/Lonely.cs')
    expect(lonely.data.verdict).toBe('supported')
    expect(JSON.stringify(lonely)).toMatch(/assembly scan\(s\) .*GetTypes\(\) at Other\/Lonely\.cs.* name no assembly the index can read/)
  })

  it('FR11136 find_unused states the scans whose assembly it cannot read when it lists an unused C# class', () => {
    const found = tool(dataDir, 'find_unused', { path_prefix: 'Other' })
    expect(found.limitations.join(' ')).toMatch(/1 assembly scan .*GetTypes\(\) at Other\/Lonely\.cs.* no assembly the index can read/)
  })
})
