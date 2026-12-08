using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// Refit outbound HTTP: an interface method with a Refit verb attribute dispatches to the endpoint its path names, without the query
/// string. The path is relative to the client's base address, which the rule does not read. A client registered with
/// <c>AddRefitClient&lt;T&gt;(httpClientName: "orders")</c> names the service its calls go to: each call to a method of T calls that service,
/// from the code that makes it. A name that is not a compile-time constant stays unresolved on the registering code.
/// </summary>
public sealed class RefitClients : IExtractor
{
    public string Id => "refit";

    private static readonly Dictionary<string, string> Verbs = new()
    {
        ["GetAttribute"] = "GET", ["PostAttribute"] = "POST", ["PutAttribute"] = "PUT", ["DeleteAttribute"] = "DELETE",
        ["PatchAttribute"] = "PATCH", ["HeadAttribute"] = "HEAD", ["OptionsAttribute"] = "OPTIONS",
    };

    /// <summary>The service each Refit interface is registered under, by qualified name.</summary>
    // shortcut: an interface registered under two names keeps the last; key by project if a repository does that.
    private readonly Dictionary<string, string> services = [];
    private readonly List<(ExtractionContext Context, string Caller, SyntaxNode Site, string Interface)> calls = [];

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var invocation in tree.GetRoot().DescendantNodes().OfType<InvocationExpressionSyntax>())
                NamedClient(context, model, invocation);
            foreach (var declaration in tree.GetRoot().DescendantNodes().OfType<MethodDeclarationSyntax>())
            {
                if (declaration is not { Parent: InterfaceDeclarationSyntax, AttributeLists.Count: > 0 } || model.GetDeclaredSymbol(declaration) is not { } method || context.LocalIdOf(method) is not { } methodId) continue;
                foreach (var attribute in method.GetAttributes())
                {
                    if (attribute is not { AttributeClass: { } type, ConstructorArguments: [{ Value: string path }, ..], ApplicationSyntaxReference: { } reference }
                        || Namespace(type) != "Refit" || !Verbs.TryGetValue(type.Name, out var verb)) continue;
                    var site = reference.GetSyntax();
                    var endpoint = context.Declare("endpoint", Endpoint(verb, path.Split('?')[0]), site);
                    context.Relate("dispatches_to", methodId, site, endpoint, new Dictionary<string, string> { ["direction"] = "outbound", ["rule"] = "refit" });
                }
            }
        }
    }

    private void NamedClient(ExtractionContext context, SemanticModel model, InvocationExpressionSyntax invocation)
    {
        if (model.GetOperation(invocation) is not IInvocationOperation { TargetMethod: var method } operation || context.OwnerOf(invocation) is not { } caller) return;
        if (method.Name == "AddRefitClient" && Namespace(method) == "Refit" && method.TypeArguments is [var client])
        {
            if (operation.Arguments.FirstOrDefault(a => a.Parameter is { Name: "httpClientName" })?.Value is not { } named || named.ConstantValue is { HasValue: true, Value: null }) return;
            if (named.ConstantValue is { HasValue: true, Value: string name })
            {
                services[DeclarationIndex.Qualified(client)] = name;
                context.Trace?.Touch("refit", DeclarationIndex.Qualified(client));
            }
            else context.Unresolved("calls_service", caller, invocation, "outside_capability", Rule("refit_client_name", "the client name is not a compile-time constant"));
        }
        else if (method.ContainingType is { TypeKind: TypeKind.Interface } type && method.GetAttributes().Any(a => a.AttributeClass is { } c && Namespace(c) == "Refit" && Verbs.ContainsKey(c.Name)))
        {
            // A warm process reads a client's calls and registrations together, and relates each call's service to the file that makes it (#1196).
            calls.Add((context, caller, invocation, DeclarationIndex.Qualified(type.OriginalDefinition)));
            context.Trace?.Touch("refit", DeclarationIndex.Qualified(type.OriginalDefinition));
            context.Trace?.Entry(("refit", calls.Count - 1));
        }
    }

    public void Finish()
    {
        for (var i = 0; i < calls.Count; i++)
        {
            var (context, caller, site, type) = calls[i];
            context.Trace?.Enter(("refit", i));
            if (services.TryGetValue(type, out var name)) context.Relate("calls_service", caller, site, context.Declare("service", name, site), Rule("refit_client_name"));
        }
    }
}
