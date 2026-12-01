using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;

namespace Proofmesh.Adapter.CSharp.Tests;

/// <summary>FR7100 FR7102 FR7104 FR7105: EF Core migrations (#609, #659): the raw SQL of <c>Sql(...)</c> rides on an unresolved row for the core to read, and a change to a declared table is an edge to it.</summary>
public class EfMigrationsTests
{
    private const string Source = """
        namespace Microsoft.EntityFrameworkCore.Migrations
        {
            public class Migration { }
            public class MigrationAttribute(string id) : System.Attribute { }
            public class MigrationBuilder { public void Sql(string sql, bool suppressTransaction = false) { } public void DropColumn(string name, string table) { } public void CreateTable(string name) { } }
        }
        namespace App
        {
            using Microsoft.EntityFrameworkCore.Migrations;

            [Migration("20240101000000_Init")]
            public class Init : Migration
            {
                private const string Prefix = "ALTER TABLE Orders ";
                protected void Up(MigrationBuilder migrationBuilder)
                {
                    migrationBuilder.DropColumn(name: "Old", table: "orders");
                    migrationBuilder.DropColumn(name: "Old", table: "Elsewhere");
                    migrationBuilder.Sql("UPDATE Orders SET A = 1");
                    migrationBuilder.Sql(@"DROP TABLE X");
                    migrationBuilder.Sql("a\nb");
                    migrationBuilder.Sql(Prefix + "ADD C int");
                    migrationBuilder.Sql(Variable());
                }
                protected void Down(MigrationBuilder migrationBuilder) => migrationBuilder.Sql("not read");
                private static string Variable() => "";
            }
        }
        """;

    [Fact]
    public void Sql_calls_carry_their_constant_text_and_changes_resolve_to_declared_tables()
    {
        var bytes = Encoding.UTF8.GetBytes(Source);
        var tree = CSharpSyntaxTree.ParseText(Source);
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator).Where(p => p.EndsWith("System.Runtime.dll") || p.EndsWith("System.Private.CoreLib.dll")).Select(p => MetadataReference.CreateFromFile(p));
        var compilation = CSharpCompilation.Create("App", [tree], references, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        var index = new DeclarationIndex();
        index.AddTree(tree, "src/Init.cs", bytes);
        index.IndexDeclarations(compilation.GetSemanticModel(tree), tree);
        var facts = new List<FactRelationship>();
        var symbols = new List<FactSymbol>();
        var declared = new HashSet<string> { "fw#table#Orders" };
        var rule = new EfMigrations();
        rule.Extract(new ExtractionContext(compilation, new ProjectFacts("App", "App.csproj", ""), [tree], index, symbols.Add, facts.Add, declared, new ServiceRegistry(), new DispatchRegistry()));
        Assert.DoesNotContain(facts, f => f.Detail?.GetValueOrDefault("op") == "drop_column");
        rule.Finish();

        // A change to a declared table is resolved to it, whatever the case; one to a table nothing declares stays unresolved by name.
        var drops = facts.Where(f => f.Detail?.GetValueOrDefault("op") == "drop_column").OrderBy(f => f.Detail!["seq"]).Select(f => (f.Detail!["table"], f.Resolution, f.Target?.Symbol)).ToList();
        Assert.Equal([("orders", "resolved", "fw#table#Orders"), ("Elsewhere", "unresolved", (string?)null)], drops);

        // The text of each constant string (a literal, a verbatim string, one with an escape, a joined constant) and an offset where it sits in the literal as written; the variable has none.
        var raw = facts.Where(f => f.Detail?.GetValueOrDefault("rule") == "migration_raw_sql").Select(f => (f.Detail!.GetValueOrDefault("sql"), f.Detail!.GetValueOrDefault("offset"), f.Resolution, f.Detail!["revision"])).ToList();
        Assert.Equal([
            ("UPDATE Orders SET A = 1", "1", "unresolved", "20240101000000_Init"), ("DROP TABLE X", "2", "unresolved", "20240101000000_Init"), ("a\nb", null, "unresolved", "20240101000000_Init"),
            ("ALTER TABLE Orders ADD C int", null, "unresolved", "20240101000000_Init"), (null, null, "unresolved", "20240101000000_Init"),
        ], raw);
    }
}
