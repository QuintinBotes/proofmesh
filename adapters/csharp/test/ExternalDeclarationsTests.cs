using System.Globalization;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;

namespace Proofmesh.Adapter.CSharp.Tests;

/// <summary>A call into a library keeps the library's declared signatures and the summary of its documentation (#885, FR9520 to FR9526).</summary>
public class ExternalDeclarationsTests
{
    /// <summary>Documentation for every member, as an XML file beside the library would give it.</summary>
    private sealed class Docs : DocumentationProvider
    {
        protected override string? GetDocumentationForSymbol(string documentationMemberID, CultureInfo preferredCulture, CancellationToken cancellationToken = default) =>
            $"<member name=\"{documentationMemberID}\">\n  <summary>\n    Combines <see cref=\"T:System.String\"/> values, see <paramref name=\"path1\"/> and <see langword=\"null\"/>.\n  </summary>\n</member>";
        public override bool Equals(object? obj) => obj is Docs;
        public override int GetHashCode() => 1;
    }

    private static List<FactRelationship> Calls(string source, DocumentationProvider? docs)
    {
        var tree = CSharpSyntaxTree.ParseText(source, path: "a.cs");
        var compilation = CSharpCompilation.Create("t", [tree], [MetadataReference.CreateFromFile(typeof(object).Assembly.Location, documentation: docs)]);
        var index = new DeclarationIndex();
        index.AddTree(tree, "a.cs", Encoding.UTF8.GetBytes(source));
        index.IndexDeclarations(compilation.GetSemanticModel(tree), tree);
        return Extractor.Relationships(compilation.GetSemanticModel(tree), tree, index, false).Relationships.Where(r => r.Type == "calls" && r.Resolution == "resolved_external").ToList();
    }

    private const string Source = "class A { void M() { System.IO.Path.Combine(\"a\", \"b\"); System.IO.Path.Combine(\"a\", \"b\", \"c\"); } }";

    /// <summary>FR9520 the signature of each overload, sorted; FR9521 the summary of its documentation, on one line.</summary>
    [Fact]
    public void A_library_call_names_the_signature_of_every_overload_and_the_summary_of_its_documentation()
    {
        var combine = Calls(Source, new Docs()).Select(r => r.Target!.External!).First(e => e.Name == "System.IO.Path.Combine");

        Assert.Contains(combine.Declarations!, d => d.Signature == "public static string Path.Combine(string path1, string path2)");
        Assert.Contains(combine.Declarations!, d => d.Signature == "public static string Path.Combine(string path1, string path2, string path3)");
        Assert.Equal(combine.Declarations!.Select(d => d.Signature).Order(StringComparer.Ordinal), combine.Declarations!.Select(d => d.Signature));
        Assert.All(combine.Declarations!, d => Assert.Equal("Combines String values, see path1 and null.", d.Doc));
        Assert.Null(combine.DeclarationCount);
    }

    /// <summary>FR9522 the declarations of a member are bounded in count and in length.</summary>
    [Fact]
    public void A_member_with_more_overloads_than_the_bound_lists_the_first_and_counts_them_all()
    {
        var write = Calls("class A { string M() => string.Format(\"{0}\", 1); }", null).Select(r => r.Target!.External!).First(e => e.Name.EndsWith(".Format"));

        Assert.Equal(Declarations.MaxOverloads, write.Declarations!.Count);
        Assert.True(write.DeclarationCount > Declarations.MaxOverloads);
        Assert.All(write.Declarations!, d => { Assert.True(d.Signature.Length <= Declarations.MaxText); Assert.Null(d.Doc); });
    }

    /// <summary>FR9523 a file carries a member's declarations once.</summary>
    [Fact]
    public void A_file_carries_a_member_s_declarations_at_its_first_use_only()
    {
        var calls = Calls(Source, new Docs()).Where(r => r.Target!.External!.Name == "System.IO.Path.Combine").ToList();

        Assert.Equal(2, calls.Count);
        Assert.NotNull(calls[0].Target!.External!.Declarations);
        Assert.Null(calls[1].Target!.External!.Declarations);
    }

    /// <summary>FR9521 a summary is one line cut to the bound, and a member without one has none.</summary>
    [Fact]
    public void A_summary_is_one_line_cut_to_the_bound()
    {
        var long_ = "<member name=\"M:X\"><summary>" + string.Join("\n  ", Enumerable.Repeat("word", 300)) + "</summary></member>";

        var summary = Declarations.Summary(long_)!;

        Assert.Equal(Declarations.MaxText, summary.Length);
        Assert.EndsWith("…", summary);
        Assert.DoesNotContain('\n', summary);
        Assert.Null(Declarations.Summary("<member name=\"M:X\"><remarks>no summary</remarks></member>"));
    }
}
