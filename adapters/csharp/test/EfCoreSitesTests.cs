using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;

namespace Proofmesh.Adapter.CSharp.Tests;

public class EfCoreSitesTests
{
    private const string Entities = """
        namespace App
        {
            using System.Collections.Generic;
            using System.ComponentModel.DataAnnotations.Schema;
            using System.Linq;
            using System.Threading.Tasks;
            using Microsoft.EntityFrameworkCore;

            public class Order
            {
                public int Id { get; set; }
                [Column("total_amount")] public decimal Total { get; set; }
                public string? Note { get; set; }
                [NotMapped] public string Label => "x";
                public List<Line> Lines { get; set; } = new();
                public Customer? Customer { get; set; }
            }
            public class Line { public int Id { get; set; } }
            public class Customer { public int Id { get; set; } public string Name { get; set; } = ""; }
            public class Db : DbContext
            {
                public DbSet<Order> Orders { get; set; } = null!;
            }
            public class Service(Db db)
            {
                public Task<List<Order>> All() => db.Orders.Where(o => o.Total > 1).ToListAsync();
                public List<decimal> Totals() => db.Orders.OrderBy(o => o.Id).Take(5).Select(o => o.Total).ToList();
                public void Each(int[] ids) { foreach (var id in ids) db.Orders.First(o => o.Id == id); }
                public async Task Rename(int id)
                {
                    var order = await db.Orders.FirstAsync(o => o.Id == id);
                    order.Note = "n";
                    await db.SaveChangesAsync();
                }
                public void Add() { db.Orders.Add(new Order { Total = 1 }); }
                public int Plain(List<Order> orders) => orders.Where(o => o.Total > 1).ToList().Count;
            }
        }
        """;

    // Stands in for the package so every call binds.
    private const string StandIns = """
        namespace Microsoft.EntityFrameworkCore
        {
            using System;
            using System.Collections;
            using System.Collections.Generic;
            using System.Linq;
            using System.Linq.Expressions;
            using System.Threading.Tasks;
            public class DbContext { public Task<int> SaveChangesAsync() => Task.FromResult(0); }
            public class DbSet<T> : IQueryable<T> where T : class
            {
                public T Add(T e) => e;
                Type IQueryable.ElementType => typeof(T);
                Expression IQueryable.Expression => Expression.Constant(this);
                IQueryProvider IQueryable.Provider => throw new NotSupportedException();
                IEnumerator<T> IEnumerable<T>.GetEnumerator() => throw new NotSupportedException();
                IEnumerator IEnumerable.GetEnumerator() => throw new NotSupportedException();
            }
            public static class Extensions
            {
                public static Task<List<T>> ToListAsync<T>(this IQueryable<T> s) => Task.FromResult(s.ToList());
                public static Task<T> FirstAsync<T>(this IQueryable<T> s, Expression<Func<T, bool>> p) => Task.FromResult(s.First(p));
            }
        }
        """;

    private static List<IReadOnlyDictionary<string, string>> Details(params string[] sources) => Facts(sources).Select(f => f.Detail!).ToList();

    /// <summary>Each efcore_site fact as <c>method site call detail</c>, in source order.</summary>
    private static List<string> Sites(params string[] sources) => Facts(sources, out var names).Select(f => $"{names[f.Source.Symbol!].Split('.')[^1]} {f.Detail!["site"]} {f.Detail["call"]}{string.Concat(new[] { "select", "used", "columns", "kind", "unbounded", "in_loop", "returned", "saved" }.Where(f.Detail.ContainsKey).Select(k => $" {k}={f.Detail[k]}"))} -> {names[f.Target!.Symbol!]}")
        .ToList();

    private static List<FactRelationship> Facts(string[] sources) => Facts(sources, out _);

    private static List<FactRelationship> Facts(string[] sources, out Dictionary<string, string> names)
    {
        var trees = sources.Select((s, i) => CSharpSyntaxTree.ParseText(s, path: $"src/f{i}.cs")).ToList();
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator).Select(p => MetadataReference.CreateFromFile(p));
        var compilation = CSharpCompilation.Create("App", trees, references, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        var index = new DeclarationIndex();
        for (var i = 0; i < trees.Count; i++) index.AddTree(trees[i], $"src/f{i}.cs", Encoding.UTF8.GetBytes(sources[i]));
        foreach (var tree in trees) index.IndexDeclarations(compilation.GetSemanticModel(tree), tree);
        var facts = new List<FactRelationship>();
        var rule = new EfCoreSites();
        rule.Extract(new ExtractionContext(compilation, new ProjectFacts("App", "App.csproj", ""), trees, index, _ => { }, facts.Add, new HashSet<string>(), new ServiceRegistry(), new DispatchRegistry()));
        names = index.SymbolsByPath["src/f0.cs"].ToDictionary(s => s.LocalId, s => s.QualifiedName);
        return facts.Where(f => f.Detail?.GetValueOrDefault("rule") == "efcore_site").OrderBy(f => f.Site.Range.StartByte).ToList();
    }

    private static readonly string[] Expected =
    [
        "All load ToListAsync used=[\"Total\"] unbounded=true returned=true -> App.Order",
        "Totals load ToList select=[\"Total\"] used=[\"Id\"] returned=true -> App.Order",
        "Each load First used=[\"Id\"] in_loop=true -> App.Order",
        "Rename load FirstAsync used=[\"Id\"] -> App.Order",
        "Rename write SaveChanges columns=[\"Note\"] kind=assign saved=true -> App.Order",
        "Add write Add columns=[\"Total\"] kind=insert saved=false -> App.Order",
    ];

    [Fact]
    public void FR6100_FR6102_Linq_over_a_DbSet_is_a_load_and_Add_or_an_assignment_before_SaveChanges_is_a_write()
    {
        Assert.Equal(Expected, Sites(Entities, StandIns));
    }

    [Fact]
    public void FR6105_The_same_sites_are_found_when_the_package_is_missing_and_nothing_binds()
    {
        // The no-build path with an empty NuGet cache: DbContext, DbSet and every LINQ extension are unresolved, so chains are read by name.
        Assert.Equal(Expected, Sites(Entities));
    }

    private const string Repos = """
        namespace App
        {
            using System.Collections.Generic;
            using System.Linq;
            using Microsoft.EntityFrameworkCore;

            public class Widget { public int Id { get; set; } public string Name { get; set; } = ""; }
            public class Gadget { public int Id { get; set; } }
            public class AppDb : DbContext { public DbSet<Widget> Widgets { get; set; } = null!; }
            public abstract class RepoBase(AppDb db)
            {
                protected DbSet<T> Set<T>() where T : class => db.Set<T>();
            }
            public sealed class WidgetRepo(AppDb db) : RepoBase(db)
            {
                public List<Widget> Find(string n) => Set<Widget>().Where(w => w.Name == n).ToList();
                public void Add(Widget w) { Set<Widget>().Add(w); }
            }
            public class GenericRepo<T>(AppDb db) : RepoBase(db) where T : class
            {
                public List<T> All() => Set<T>().ToList();
            }
            public sealed class Closed(AppDb db) : GenericRepo<Gadget>(db) { public List<Gadget> Same() => All(); }
        }
        """;

    // Stands in for the package: Set<T>() returns a DbSet<T>.
    private const string SetStandIns = """
        namespace Microsoft.EntityFrameworkCore
        {
            public class DbContext { public DbSet<T> Set<T>() where T : class => new(); }
            public class DbSet<T> : System.Linq.IQueryable<T> where T : class
            {
                public T Add(T e) => e;
                System.Type System.Linq.IQueryable.ElementType => typeof(T);
                System.Linq.Expressions.Expression System.Linq.IQueryable.Expression => System.Linq.Expressions.Expression.Constant(this);
                System.Linq.IQueryProvider System.Linq.IQueryable.Provider => throw new System.NotSupportedException();
                System.Collections.Generic.IEnumerator<T> System.Collections.Generic.IEnumerable<T>.GetEnumerator() => throw new System.NotSupportedException();
                System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => throw new System.NotSupportedException();
            }
        }
        """;

    [Fact]
    public void FR7650_FR7653_A_Set_of_a_declared_entity_wrapped_by_a_repository_base_is_a_load_or_write_of_that_entity_and_a_generic_repositorys_own_Set_of_T_is_not()
    {
        Assert.Equal(
        [
            "Find load ToList used=[\"Name\"] unbounded=true returned=true -> App.Widget",
            "Add write Add columns=[] kind=insert saved=false -> App.Widget",
        ], Sites(Repos, SetStandIns));
    }

    [Fact]
    public void FR7651_A_Set_call_that_names_its_entity_and_did_not_bind_is_matched_by_name_and_marked_inferred()
    {
        // No package and no wrapper: the context's own Set<Widget>() is an unresolved call, read by its name and type argument.
        const string own = "namespace App { using System.Linq; public class Widget { public int Id { get; set; } } public class AppDb : Microsoft.EntityFrameworkCore.DbContext { public object Load() => Set<Widget>().ToList(); } }";
        var detail = Details(own);
        Assert.Single(detail);
        Assert.Contains("matched by name", detail[0]["inferred"]);
        Assert.DoesNotContain(Details(Repos, SetStandIns), d => d.ContainsKey("inferred"));
    }
}
