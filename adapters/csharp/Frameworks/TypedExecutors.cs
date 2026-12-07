using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// A typed executor (#1043): a call passes an argument of concrete class or struct type Q to a parameter typed as an interface (IQuery of a result, or a marker), and exactly one
/// class in the repository implements a generic interface whose first type argument is Q and has a Handle, HandleAsync or Execute* method taking a Q. The executor resolves that
/// handler from the service provider, so the call dispatches to it, as MediatR's does (settled in MediatR's Finish, which this rule's Finish runs before). It needs no knowledge
/// of the executor's name. A pipeline behaviour (a Handle that also takes the next delegate) is not a handler (FR10741). A call that a mediator or bus rule already dispatches is not read again; a Q with no handler or with two stays as it was.
/// </summary>
public sealed class TypedExecutors(DeclaredClients? declared = null) : IExtractor
{
    public string Id => "typed-executors";

    private readonly Dictionary<string, List<(string Class, string Method)>> handlers = new(StringComparer.Ordinal);
    private readonly List<(ExtractionContext Context, string Caller, SyntaxNode Site, string Request)> calls = [];
    private DispatchRegistry? registry;

    public void Extract(ExtractionContext context)
    {
        registry ??= context.Dispatches;
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                switch (node)
                {
                    case TypeDeclarationSyntax declaration when model.GetDeclaredSymbol(declaration) is INamedTypeSymbol { IsAbstract: false } type && context.LocalIdOf(type) is { } classId:
                        foreach (var request in type.AllInterfaces.Where(i => i.IsGenericType).Select(i => i.TypeArguments[0]).OfType<INamedTypeSymbol>()
                                     .Where(q => q.TypeKind is TypeKind.Class or TypeKind.Struct).Distinct(SymbolEqualityComparer.Default).Cast<INamedTypeSymbol>())
                        {
                            if (context.LocalIdOf(request) is not { } requestId) continue;
                            var method = type.GetMembers().OfType<IMethodSymbol>().FirstOrDefault(m => m.MethodKind == MethodKind.Ordinary && (m.Name is "Handle" or "HandleAsync" || m.Name.StartsWith("Execute", StringComparison.Ordinal))
                                && m.Parameters.FirstOrDefault()?.Type is { } first && SymbolEqualityComparer.Default.Equals(first, request) && !m.Parameters.Any(p => p.Type.TypeKind == TypeKind.Delegate));
                            if (method is null || context.LocalIdOf(method) is not { } methodId) continue;
                            if (!handlers.TryGetValue(requestId, out var known)) handlers[requestId] = known = [];
                            known.Add((classId, methodId));
                            // Handlers and calls meet by request, as MediatR's do: a warm process follows the key (#1196).
                            context.Trace?.Touch("req", requestId);
                        }
                        break;
                    case InvocationExpressionSyntax invocation when model.GetSymbolInfo(invocation).Symbol is IMethodSymbol method && declared?.Covers(method) != true && context.OwnerOf(invocation) is { } caller:
                        var arguments = invocation.ArgumentList.Arguments;
                        for (var i = 0; i < arguments.Count; i++)
                        {
                            var parameter = arguments[i].NameColon is { } named ? method.Parameters.FirstOrDefault(p => p.Name == named.Name.Identifier.Text) : i < method.Parameters.Length ? method.Parameters[i] : null;
                            if (parameter?.Type is INamedTypeSymbol { TypeKind: TypeKind.Interface } contract && !InNamespace(contract, "System") && !InNamespace(contract, "Microsoft")
                                && model.GetTypeInfo(arguments[i].Expression).Type is INamedTypeSymbol { TypeKind: TypeKind.Class or TypeKind.Struct } argument
                                && context.LocalIdOf(argument) is { } requestId && argument.AllInterfaces.Any(c => SymbolEqualityComparer.Default.Equals(c, contract)))
                            {
                                calls.Add((context, caller, invocation, requestId));
                                context.Trace?.Touch("req", requestId);
                                context.Trace?.Entry(("typed", calls.Count - 1));
                            }
                        }
                        break;
                }
            }
        }
    }

    public void Finish()
    {
        if (registry is null) return;
        var dispatched = registry.Dispatches.Select(d => d.Site).ToHashSet();
        var at = 0;
        foreach (var (context, caller, site, request) in calls)
        {
            registry.Trace?.Enter(("typed", at++));
            registry.Trace?.Touch("req", request);
            if (dispatched.Contains(site) || !handlers.TryGetValue(request, out var found) || found.Select(f => f.Class).Distinct().Count() != 1) continue;
            // A recognised rule may already know the handler (a class named *Handler); else this one declares it.
            if (!registry.Handlers.ContainsKey(request))
            {
                registry.Handlers[request] = [found[0].Class];
                registry.HandleMethods[request] = [.. found.Select(f => f.Method).Distinct()];
            }
            else if (!registry.Handlers[request].Contains(found[0].Class)) continue;
            registry.Dispatches.Add((context, caller, site, request, "typed-executor"));
            registry.Trace?.Entry(registry.Dispatches.Count - 1);
            dispatched.Add(site);
        }
    }
}
