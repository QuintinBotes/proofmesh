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

    /// <summary>Each efcore_site fact as <c>method site call detail</c>, in source order.</summary>
    private static List<string> Sites(params string[] sources)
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
        var names = index.SymbolsByPath["src/f0.cs"].ToDictionary(s => s.LocalId, s => s.QualifiedName);
        return facts.Where(f => f.Detail?.GetValueOrDefault("rule") == "efcore_site").OrderBy(f => f.Site.Range.StartByte)
            .Select(f => $"{names[f.Source.Symbol!].Split('.')[^1]} {f.Detail!["site"]} {f.Detail["call"]}{string.Concat(new[] { "select", "used", "columns", "kind", "unbounded", "in_loop", "returned", "saved" }.Where(f.Detail.ContainsKey).Select(k => $" {k}={f.Detail[k]}"))} -> {names[f.Target!.Symbol!]}")
            .ToList();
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
}
