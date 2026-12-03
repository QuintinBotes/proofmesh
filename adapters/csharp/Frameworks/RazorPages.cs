using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// A routable Blazor component (`@page "/orders"`, GET) and a Razor Page (`@page`, any verb) is an endpoint the framework runs: it exposes the
/// class of its file (#881). The route is read from the marker the Razor reading puts on the class, so it is cited at the file's `@page` line.
/// </summary>
public sealed class RazorPages : IExtractor
{
    public string Id => "razor_pages";

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            if (context.RazorOf(tree) is null) continue;
            var model = context.Model(tree);
            var verb = context.PathOf(tree)!.EndsWith(".cshtml", StringComparison.OrdinalIgnoreCase) ? "ANY" : "GET";
            foreach (var declaration in tree.GetRoot().DescendantNodes().OfType<ClassDeclarationSyntax>())
                foreach (var attribute in declaration.AttributeLists.SelectMany(l => l.Attributes).Where(a => a.Name.ToString() == "global::Proofmesh.RazorPage"))
                    if (attribute.ArgumentList?.Arguments is [{ Expression: LiteralExpressionSyntax { Token.Value: string route } literal }]
                        && model.GetDeclaredSymbol(declaration) is { } type && context.LocalIdOf(type) is { } typeId)
                        context.Relate("exposes", context.Declare("endpoint", Endpoint(verb, route), literal), literal, typeId, Rule("razor_page"));
        }
    }
}
