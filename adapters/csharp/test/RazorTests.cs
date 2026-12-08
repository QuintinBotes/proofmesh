using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;

namespace Proofmesh.Adapter.CSharp.Tests;

// #881: a .razor file read as C# without the Razor source generator, every fact cited at the file's own text.
// Traced in policy/traceability.json: FR9640 FR9641 FR9642 FR9643 FR9644 FR9645 FR9646 FR9648 FR9654 FR9655.
public class RazorTests
{
    private sealed record Read(List<FactRelationship> Relationships, List<FactSymbol> Symbols, byte[] Bytes, RazorTree Tree)
    {
        public string Text(FactRange r) => Encoding.UTF8.GetString(Bytes[r.StartByte..r.EndByte]);
        public List<string> Calls => Relationships.Where(r => r.Type == "calls").Select(r => Text(r.Site.Range)).Order().ToList();
    }

    private static Read Analyse(string razor, string path = "Pages/Demo.razor")
    {
        var bytes = Encoding.UTF8.GetBytes(razor);
        var tree = Razor.Generate(path, razor, "App", []);
        var syntax = CSharpSyntaxTree.ParseText(tree.Code, path: path);
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator).Select(p => MetadataReference.CreateFromFile(p));
        var compilation = CSharpCompilation.Create("t", [syntax], references, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        var index = new DeclarationIndex();
        index.AddRazorTree(syntax, path, bytes, razor, tree);
        var model = compilation.GetSemanticModel(syntax, ignoreAccessibility: true);
        index.IndexDeclarations(model, syntax);
        return new Read(Extractor.Relationships(model, syntax, index, false).Relationships, index.SymbolsByPath[path], bytes, tree);
    }

    [Fact]
    public void A_call_in_code_or_in_markup_is_cited_at_its_own_text_after_text_that_is_not_ascii()
    {
        var razor = "<p>é😀 @Format(1)</p>\n@(Format(2))\n@code {\n    private int Format(int n) => n;\n    private int Both() => Format(3);\n}\n";

        var read = Analyse(razor);

        Assert.Equal(["Format(1)", "Format(2)", "Format(3)"], read.Calls);
        Assert.Equal([1, 2, 5], read.Relationships.Where(r => r.Type == "calls").Select(r => r.Site.Range.StartLine).Order());
    }

    [Fact]
    public void The_component_is_a_class_of_the_whole_file_and_an_inject_is_a_property_cited_at_its_directive()
    {
        var razor = "é\n@inject IFoo Foo\n<p>@Foo</p>\n@code { int n; }\n";

        var read = Analyse(razor, "Pages/Orders.razor");
        var component = read.Symbols.Single(s => s.Kind == "class");
        var property = read.Symbols.Single(s => s.Kind == "property");

        Assert.Equal("App.Pages.Orders", component.QualifiedName);
        Assert.Equal((0, read.Bytes.Length, 1, 4), (component.Range.StartByte, component.Range.EndByte, component.Range.StartLine, component.Range.EndLine));
        Assert.Equal("@inject IFoo Foo", read.Text(property.Range));
        Assert.Equal("n", read.Symbols.Single(s => s.Kind == "field").Name);
    }

    [Fact]
    public void Statements_with_markup_bodies_are_read_through_else_and_switch_and_line_markup()
    {
        var razor = "@if (Ok()) { <p>@A()</p> } else if (Ok()) { <p>@B()</p> } else { @:@C()\n }\n@foreach (var i in new[] { 1 }) { <li>@D(i)</li> }\n@switch (1) { case 1: <b>@E()</b> break; }\n@code { bool Ok() => true; int A() => 1; int B() => 2; int C() => 3; int D(int i) => i; int E() => 5; }\n";

        Assert.Equal(["A()", "B()", "C()", "D(i)", "E()", "Ok()", "Ok()"], Analyse(razor).Calls);
    }

    // FR11880 FR11881: a line's tag after `@Html.X()` in a code block is markup.
    [Fact]
    public void A_line_that_starts_with_a_tag_after_an_expression_in_a_code_block_is_markup()
    {
        var razor = "@using (Html.BeginForm())\n{\n    @Html.AntiForgeryToken()\n    <input type=\"text\" name=\"Name\" />\n    <button type=\"submit\">Send</button>\n}\n";

        var tree = Razor.Generate("Views/Home/Contact.cshtml", razor, "App", []);

        Assert.Empty(CSharpSyntaxTree.ParseText(tree.Code).GetDiagnostics());
    }

    [Fact]
    public void An_escaped_at_an_address_and_a_comment_are_text()
    {
        var razor = "<p>@@A() mail@host</p>\n@* @B() *@\n<script>if (x<y) { C(); }</script>\n@code { int A() => 1; int B() => 2; void C() { } }\n";

        Assert.Empty(Analyse(razor).Calls);
    }

    [Fact]
    public void An_event_handler_is_a_reference_to_the_method_and_a_tag_with_a_capital_names_a_component()
    {
        var razor = "<button @onclick=\"Save\" class=\"b @Css()\">x</button>\n<Child Value=\"@Item\" OnX=\"@(() => Save())\" Text=\"Item\" />\n<child />\n@code { int Item; string Css() => \"\"; void Save() { } }\n";

        var read = Analyse(razor);

        Assert.Equal(["Css()", "Save()"], read.Calls);
        Assert.Contains(read.Relationships, r => r.Type == "references" && r.Detail?.GetValueOrDefault("use") == "method_group" && read.Text(r.Site.Range) == "Save");
        Assert.Equal(["Child"], read.Tree.Tags.Select(t => t.Name));
        Assert.Contains(read.Relationships, r => r.Type == "references" && read.Text(r.Site.Range) == "Item" && r.Site.Range.StartLine == 2);
    }

    [Fact]
    public void A_section_and_a_script_in_it_are_read()
    {
        var razor = "@section Scripts {\n    <script>var x = @A();</script>\n}\n@code { int A() => 1; }\n";

        Assert.Equal(["A()"], Analyse(razor).Calls);
    }

    [Theory]
    [InlineData("<p>x</p>\n@code {\n    int a;\n", "an @code block is not closed")]
    [InlineData("@(Foo(\n", "an @( expression is not closed")]
    [InlineData("@if (a) <p>x</p>\n", "an @if statement has no braced body")]
    [InlineData("@{\n    var a = 1;\n", "a code block is not closed")]
    public void What_the_reading_cannot_follow_is_named(string razor, string gap)
    {
        Assert.Contains(gap, Analyse(razor).Tree.Gaps.Select(g => g.Why));
    }

    [Fact]
    public void A_file_with_nothing_in_it_declares_no_class_and_an_imports_file_lends_its_usings()
    {
        Assert.DoesNotContain("class", Razor.Generate("Empty.razor", " \n", "App", []).Code);
        Assert.Equal(["Shop.Web", "Microsoft.AspNetCore.Components"], Razor.UsingLines("@using Shop.Web\n  @using Microsoft.AspNetCore.Components\n@inject IFoo Foo\n@using (var x = 1) { }\n"));
    }

    [Fact]
    public void A_view_is_a_class_of_its_path_and_a_page_a_class_with_the_model_it_names()
    {
        var page = Razor.Generate("Pages/Index.cshtml", "@page\n@model IndexModel\n", "App", []).Code;
        var view = Razor.Generate("Views/Home/Index.cshtml", "@model Foo.Bar\n", "App", []).Code;

        Assert.Contains("namespace App.Pages;", page);
        Assert.Contains("class Pages_Index : global::Microsoft.AspNetCore.Mvc.RazorPages.Page", page);
        Assert.Contains("public IndexModel Model => default!;", page);
        Assert.Contains("namespace AspNetCoreGeneratedDocument;", view);
        Assert.Contains("class Views_Home_Index : global::Microsoft.AspNetCore.Mvc.Razor.RazorPage<Foo.Bar>", view);
    }

    // FR9654: a file ending inside a character literal is a gap, not an exception.
    [Theory]
    [InlineData("@code { char c = '\\")]
    [InlineData("@{ var c = '\\")]
    [InlineData("@(Foo('\\")]
    public void A_file_ending_inside_a_character_literal_is_a_gap_not_a_failure(string razor)
    {
        var tree = Razor.Generate("Pages/P.razor", razor, "App", []);

        Assert.NotEmpty(tree.Gaps);
    }

    // FR9655: only `<Name` followed by whitespace, `/` or `>` is a tag, and nothing in a script or style is.
    [Fact]
    public void A_less_than_sign_or_script_text_is_not_a_component_tag()
    {
        var razor = "<script>if (i<Child ) { x = '<Child />'; }</script>\n<style>a<Child b {}</style>\n<p>for (i<Child;i++) a<Child.Name;</p>\n<Real />\n";

        Assert.Equal(["Real"], Razor.Generate("Pages/P.razor", razor, "App", []).Tags.Select(t => t.Name));
    }

    // Every character of what is generated stands for a place in the file, whatever part of the file was written so far: a truncated file is a gap, not a failure.
    [Fact]
    public void Any_prefix_of_a_file_is_read_without_failing_and_maps_every_character_into_the_file()
    {
        const string razor = "@page \"/x\"\n@using System.Text\n@inject IFoo Foo\n@typeparam T\n<h1 class=\"a @Css()\">é @Title</h1>\n@if (a) { <p>@B()</p> } else { <Child Value=\"@(C())\" @onclick=\"() => D()\" /> }\n@foreach (var i in xs) { @:line @i\n <li>@i</li> }\n@try { <b>x</b> } catch (Exception e) { <i>@e.Message</i> } finally { }\n@do { <p/> } while (a);\n@section S { <script>var x = '@Foo';</script> }\n@* c *@ <!-- h --> @@ a@b\n@{ var s = \"}\" + '{'; }\n@code { string Title => $\"{1}\"; @* x *@ void M() { } }\n";
        for (var n = 0; n <= razor.Length; n++)
        {
            var prefix = razor[..n];
            var tree = Razor.Generate("Pages/P.razor", prefix, "App", ["System"]);
            Assert.Equal(tree.Code.Length + 1, tree.Map.Length);
            Assert.All(tree.Map, k => Assert.InRange(k, 0, prefix.Length));
        }
        Assert.Empty(Razor.Generate("Pages/P.razor", razor, "App", []).Gaps);
        Assert.Equal(["Child"], Razor.Generate("Pages/P.razor", razor, "App", []).Tags.Select(t => t.Name));
    }

    [Fact]
    public void A_namespace_directive_names_the_namespace_and_inherits_and_implements_name_the_bases()
    {
        var code = Razor.Generate("A/B.razor", "@namespace My.Own\n@inherits Base\n@implements IDisposable\n@typeparam T where T : class\n", "App", []).Code;

        Assert.Contains("namespace My.Own;", code);
        Assert.Contains("public partial class B<T> : Base, IDisposable where T : class", code);
    }
}
