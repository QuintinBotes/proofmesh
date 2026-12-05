using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;

namespace Proofmesh.Adapter.CSharp.Tests;

// #1164: what a warm C# process keeps between indexes, and when it drops it.
// Traced in policy/traceability.json: FR11401 FR11402.
public class WarmCacheTests
{
    private static readonly CSharpParseOptions Parse = new(LanguageVersion.Preview);
    private const string Project = "<Project Sdk=\"Microsoft.NET.Sdk\"></Project>";

    private static CapturedWorkspace Workspace(string root, IReadOnlyList<string> sources, IReadOnlyDictionary<string, string>? config = null) =>
        new(root, sources, config ?? new Dictionary<string, string> { ["App/App.csproj"] = Project });

    private static SyntaxTree Tree(WarmCache warm, string path, string text) =>
        warm.Tree(path, Encoding.UTF8.GetBytes(text), Parse, () => CSharpSyntaxTree.ParseText(text, Parse, path));

    [Fact]
    public void FR11402_a_project_shaping_file_changes_the_shape_and_a_cs_file_added_or_removed_does_not()
    {
        var root = Directory.CreateTempSubdirectory("pm-warm-shape-").FullName;
        var shape = WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs"]), "{}");
        Assert.Equal(shape, WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs", "App/B.cs"]), "{}"));
        Assert.Equal(shape, WarmCache.ShapeOf("no_execution", Workspace(root, []), "{}"));
        var changed = new List<string>
        {
            WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs"], new Dictionary<string, string> { ["App/App.csproj"] = Project.Replace("></Project>", "><PropertyGroup><DefineConstants>X</DefineConstants></PropertyGroup></Project>") }), "{}"),
            WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs"], new Dictionary<string, string> { ["App/App.csproj"] = Project, ["Directory.Packages.props"] = "<Project />" }), "{}"),
            WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs"], new Dictionary<string, string> { ["App/App.csproj"] = Project, ["global.json"] = "{}" }), "{}"),
            WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs", "App/Page.razor"]), "{}"),
            WarmCache.ShapeOf("trusted_build", Workspace(root, ["App/A.cs"]), "{}"),
            WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs"]), "{\"conventions\":{}}"),
        };
        Assert.DoesNotContain(shape, changed);
        // A lock file is not captured: it is read from disk.
        Directory.CreateDirectory(Path.Combine(root, "App"));
        File.WriteAllText(Path.Combine(root, "App", "packages.lock.json"), "{}");
        Assert.NotEqual(shape, WarmCache.ShapeOf("no_execution", Workspace(root, ["App/A.cs"]), "{}"));
    }

    [Fact]
    public void FR11401_FR11402_a_tree_is_kept_for_the_same_text_and_shape_and_everything_is_dropped_for_another_shape()
    {
        var warm = new WarmCache();
        warm.Begin("one");
        var a = Tree(warm, "A.cs", "class A { }");
        var b = Tree(warm, "B.cs", "class B { }");
        warm.End();
        warm.Begin("one");
        Assert.Same(a, Tree(warm, "A.cs", "class A { }"));
        var edited = Tree(warm, "B.cs", "class B { int X; }");
        Assert.NotSame(b, edited);
        warm.End();
        // Another shape: nothing is kept, the same text included.
        warm.Begin("two");
        Assert.NotSame(a, Tree(warm, "A.cs", "class A { }"));
        warm.End();
        // A file this index did not read is not kept for the next.
        warm.Begin("two");
        var c = Tree(warm, "C.cs", "class C { }");
        warm.End();
        warm.Begin("two");
        Assert.NotSame(a, Tree(warm, "A.cs", "class A { }"));
        Assert.Same(c, Tree(warm, "C.cs", "class C { }"));
    }

    [Fact]
    public void FR11401_a_compilation_is_kept_with_only_the_changed_tree_replaced_and_built_anew_when_its_files_change()
    {
        var references = new[] { MetadataReference.CreateFromFile(typeof(object).Assembly.Location) };
        var warm = new WarmCache();
        warm.Begin("s");
        var a = Tree(warm, "A.cs", "public class A { }");
        var b = Tree(warm, "B.cs", "public class B { }");
        var first = warm.Compilation("App.csproj", "App", [a, b], references);
        warm.End();
        // Nothing changed: the same compilation.
        warm.Begin("s");
        Assert.Same(first, warm.Compilation("App.csproj", "App", [Tree(warm, "A.cs", "public class A { }"), Tree(warm, "B.cs", "public class B { }")], references));
        warm.End();
        // One file edited: its tree is replaced in place, the other kept, in the same order.
        warm.Begin("s");
        var edited = Tree(warm, "B.cs", "public class B { public int X; }");
        var second = warm.Compilation("App.csproj", "App", [Tree(warm, "A.cs", "public class A { }"), edited], references);
        Assert.NotSame(first, second);
        Assert.Equal([a, edited], second.SyntaxTrees);
        Assert.NotNull(second.GetTypeByMetadataName("B")!.GetMembers("X").SingleOrDefault());
        warm.End();
        // A file added: built anew from the kept trees, in the order given.
        warm.Begin("s");
        var added = Tree(warm, "0.cs", "public class Zero { }");
        var third = warm.Compilation("App.csproj", "App", [added, a, edited], references);
        Assert.Equal([added, a, edited], third.SyntaxTrees);
        Assert.Empty(third.GetDiagnostics(TestContext.Current.CancellationToken).Where(d => d.Severity == DiagnosticSeverity.Error));
    }
}
