using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;

namespace Proofmesh.Adapter.CSharp.Tests;

// Hand-written expectations for linq2db (#801; FR8630 to FR8633).
public class Linq2DbTests
{
    private const string App = """
        namespace App
        {
            using System.Collections.Generic;
            using System.Linq;
            using LinqToDB;
            using LinqToDB.Mapping;

            [Table("orders", Schema = "sales")]
            public class Order
            {
                [Column] public int Id { get; set; }
                [Column("total_amount")] public decimal Total { get; set; }
                [Column(IsColumn = false)] public string Label => "x";
                [NotColumn] public string Skip { get; set; } = "";
                public string Unmarked { get; set; } = "";
            }
            [Table(Name = "widgets", IsColumnAttributeRequired = false)]
            public class Widget { public int Id { get; set; } [NotColumn] public int Skip { get; set; } }
            [Table] public class Gadget { [Column] public int Id { get; set; } }
            public class Db : DataConnection { public ITable<Widget> Widgets => this.GetTable<Widget>(); }
            public class Repo(Db db)
            {
                public List<Order> All() => db.GetTable<Order>().Where(o => o.Id > 1).ToList();
                public List<Widget> Some() => db.Widgets.ToList();
                public void Add() { db.Insert(new Order { Total = 1 }); }
                public void Reprice() => db.GetTable<Order>().Set(o => o.Total, 2m).Update();
                public int Purge() => db.GetTable<Order>().Where(o => o.Id == 0).Delete();
            }
        }
        """;

    // Stands in for the package so every call binds.
    private const string StandIns = """
        namespace LinqToDB
        {
            using System;
            using System.Collections;
            using System.Collections.Generic;
            using System.Linq;
            using System.Linq.Expressions;
            public interface IDataContext { }
            public class DataConnection : IDataContext { public ITable<T> GetTable<T>() where T : class => throw new NotSupportedException(); }
            public interface ITable<T> : IQueryable<T> where T : notnull { }
            public interface IUpdatable<T> { }
            public static class DataExtensions { public static int Insert<T>(this IDataContext db, T obj) where T : notnull => 0; }
            public static class LinqExtensions
            {
                public static int Delete<T>(this IQueryable<T> s) => 0;
                public static IUpdatable<T> Set<T, V>(this IQueryable<T> s, Expression<Func<T, V>> c, V v) => throw new NotSupportedException();
                public static int Update<T>(this IUpdatable<T> s) => 0;
            }
        }
        namespace LinqToDB.Mapping
        {
            using System;
            public class TableAttribute : Attribute { public TableAttribute() { } public TableAttribute(string n) { Name = n; } public string? Name { get; set; } public string? Schema { get; set; } public bool IsColumnAttributeRequired { get; set; } = true; }
            public class ColumnAttribute : Attribute { public ColumnAttribute() { } public ColumnAttribute(string n) { Name = n; } public string? Name { get; set; } public bool IsColumn { get; set; } = true; }
            public class NotColumnAttribute : Attribute { }
        }
        """;

    private static (List<FactRelationship> Facts, Dictionary<string, string> Names) Run(params string[] sources)
    {
        var trees = sources.Select((s, i) => CSharpSyntaxTree.ParseText(s, path: $"src/f{i}.cs")).ToList();
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator).Select(p => MetadataReference.CreateFromFile(p));
        var compilation = CSharpCompilation.Create("App", trees, references, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        var index = new DeclarationIndex();
        for (var i = 0; i < trees.Count; i++) index.AddTree(trees[i], $"src/f{i}.cs", Encoding.UTF8.GetBytes(sources[i]));
        foreach (var tree in trees) index.IndexDeclarations(compilation.GetSemanticModel(tree), tree);
        var facts = new List<FactRelationship>();
        var context = new ExtractionContext(compilation, new ProjectFacts("App", "App.csproj", ""), trees, index, _ => { }, facts.Add, new HashSet<string>(), new ServiceRegistry(), new DispatchRegistry());
        new Linq2DbMapping().Extract(context);
        new EfCoreSites().Extract(context);
        return (facts, index.SymbolsByPath["src/f0.cs"].ToDictionary(s => s.LocalId, s => s.QualifiedName));
    }

    /// <summary>Each linq2db fact as <c>kind owner call detail</c>, in source order: maps_to as <c>map entity table columns</c>.</summary>
    private static List<string> Lines(params string[] sources)
    {
        var (facts, names) = Run(sources);
        var last = (string id) => names[id].Split('.')[^1];
        return facts.Where(f => f.Detail?.GetValueOrDefault("rule") is "linq2db_table" or "linq2db_site").OrderBy(f => f.Site.Range.StartByte).Select(f => f.Detail!["rule"] == "linq2db_table"
            ? $"map {last(f.Source.Symbol!)} {names.GetValueOrDefault(f.Target!.Symbol!) ?? "table"} {f.Detail["columns"]}{(f.Detail.ContainsKey("inferred") ? " inferred" : "")}"
            : $"{last(f.Source.Symbol!)} {f.Detail["site"]} {f.Detail["call"]}{string.Concat(new[] { "kind", "columns", "unbounded", "saved" }.Where(f.Detail.ContainsKey).Select(k => $" {k}={f.Detail[k]}"))}{(f.Detail.ContainsKey("inferred") ? " inferred" : "")}").ToList();
    }

    private static readonly string[] Expected =
    [
        "map Order table {\"Id\":\"Id\",\"Total\":\"total_amount\"}",
        "map Widget table {\"Id\":\"Id\"}",
        "map Gadget table {\"Id\":\"Id\"}",
        "All load ToList unbounded=true",
        "Some load ToList unbounded=true",
        "Add write Insert kind=insert columns=[\"Total\"] saved=true",
        "Reprice write Update kind=update columns=[\"Total\"] saved=true",
        "Purge write Delete kind=delete columns=[] saved=true",
    ];

    [Fact]
    public void FR8630_FR8631_FR8632_Table_and_Column_map_an_entity_and_GetTable_chains_and_Insert_Update_Delete_are_sites()
    {
        Assert.Equal(Expected, Lines(App, StandIns));
    }

    [Fact]
    public void FR8633_The_same_facts_are_read_by_name_and_marked_inferred_when_the_package_is_missing()
    {
        var by = Lines(App);
        Assert.Equal(Expected.Length, by.Count);
        Assert.All(by, l => Assert.EndsWith(" inferred", l));
        Assert.Equal(Expected, by.Select(l => l[..^" inferred".Length]));
    }

    [Fact]
    public void FR8633_Nothing_is_matched_by_name_in_a_file_with_no_using_of_LinqToDB()
    {
        // The same names, but no LinqToDB using and no package: a [Table], GetTable<T>() and Insert are another library's.
        var other = App.Replace("using LinqToDB;", "").Replace("using LinqToDB.Mapping;", "");
        Assert.Empty(Lines(other));
    }
}
