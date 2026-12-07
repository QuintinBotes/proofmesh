using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// MediatR: a concrete class implementing IRequestHandler or INotificationHandler handles its request type. A Send or Publish call whose
/// request has a statically known class or struct type dispatches to every handler of exactly that type, in any project; a call whose
/// request type is not known, or that no handler in the repository handles, stays unresolved on the caller.
/// nopCommerce events work the same way: a class implementing IConsumer of an event handles it, and Nop.Core.Events.IEventPublisher.PublishAsync dispatches to its HandleEventAsync.
/// The dispatch also targets each handler's Handle method, the one MediatR calls. Stream handlers (CreateStream) are not read.
/// </summary>
public sealed class MediatR : IExtractor
{
    public string Id => "mediatr";

    // The handler interface (by namespace and name) and the method its dispatcher calls; nopCommerce's IConsumer is read the same way (#993).
    private static readonly Dictionary<(string Namespace, string Name), string> HandlerInterfaces = new()
    {
        [("MediatR", "IRequestHandler")] = "Handle", [("MediatR", "INotificationHandler")] = "Handle", [("Nop.Services.Events", "IConsumer")] = "HandleEventAsync",
    };
    private static readonly HashSet<string> Mediators = ["ISender", "IPublisher", "IMediator", "Mediator"];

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
                    case TypeDeclarationSyntax { BaseList: { } list } declaration when model.GetDeclaredSymbol(declaration) is { IsAbstract: false } type && context.LocalIdOf(type) is { } handlerId:
                        foreach (var baseType in list.Types)
                        {
                            if (model.GetTypeInfo(baseType.Type).Type is not { } reached) continue;
                            foreach (var handled in Supertypes(reached).OfType<INamedTypeSymbol>().Where(i => HandlerInterfaces.ContainsKey((Namespace(i), i.Name))))
                            {
                                if (context.LocalIdOf(handled.TypeArguments[0]) is not { } requestId) continue;
                                context.Relate("handles", handlerId, baseType, requestId, Rule(handled.Name));
                                if (!registry.Handlers.TryGetValue(requestId, out var known)) registry.Handlers[requestId] = known = [];
                                known.Add(handlerId);
                                // The method MediatR calls is the implementation of the interface's Handle; an explicit one is found the same way, and one inherited from a generic base is its declaration (OriginalDefinition), the symbol that has an ID.
                                if (handled.GetMembers(HandlerInterfaces[(Namespace(handled), handled.Name)]).OfType<IMethodSymbol>().FirstOrDefault() is { } contract
                                    && type is INamedTypeSymbol handlerType && handlerType.FindImplementationForInterfaceMember(contract) is IMethodSymbol implementation && context.LocalIdOf(implementation.OriginalDefinition) is { } methodId)
                                {
                                    if (!registry.HandleMethods.TryGetValue(requestId, out var methods)) registry.HandleMethods[requestId] = methods = [];
                                    methods.Add(methodId);
                                    // A handler deriving from an abstract base that declares Handle overrides it; the override is the code that runs (#1043).
                                    if (Override(handlerType, implementation) is { } overriding && context.LocalIdOf(overriding.OriginalDefinition) is { } overrideId && overrideId != methodId) methods.Add(overrideId);
                                }
                            }
                        }
                        break;
                    case InvocationExpressionSyntax invocation when InvocationName(invocation) is "Send" or "Publish" or "PublishAsync"
                        && model.GetSymbolInfo(invocation).Symbol is IMethodSymbol method && ((Namespace(method) == "MediatR" && Mediators.Contains(method.ContainingType.Name)) || (Namespace(method) == "Nop.Core.Events" && method.ContainingType.Name == "IEventPublisher"))
                        && context.OwnerOf(invocation) is { } caller:
                        context.Dispatch(caller, invocation, Request(model, invocation, method), method.Name);
                        break;
                }
            }
        }
    }

    /// <summary>Relates every dispatch any rule recorded, so house dispatchers and MediatR calls resolve against the same handlers.</summary>
    public void Finish()
    {
        if (registry is null) return;
        var at = 0;
        foreach (var d in registry.Dispatches)
        {
            // What a dispatch reads and relates is its call's, for a warm process's scoped stage (#1196).
            registry.Trace?.Enter(at++);
            if (registry.Handlers.TryGetValue(d.Request, out var found))
            {
                foreach (var handler in found) d.Context.Relate("dispatches_to", d.Caller, d.Site, handler, Rule(d.Rule));
                // The dispatch also lands on the Handle method, so inbound, tests and trace to it see the sender (#967).
                if (registry.HandleMethods.TryGetValue(d.Request, out var methods))
                    foreach (var method in methods) d.Context.Relate("dispatches_to", d.Caller, d.Site, method, Rule(d.Rule));
            }
            else
                d.Context.Unresolved("dispatches_to", d.Caller, d.Site, "outside_capability", Rule(d.Rule, "no handler of the request type is declared in the repository"));
        }
    }

    /// <summary>The method on the handler's own class chain that overrides the base's declaration.</summary>
    private static IMethodSymbol? Override(INamedTypeSymbol type, IMethodSymbol declaration)
    {
        for (var t = type; t is not null; t = t.BaseType)
            foreach (var m in t.GetMembers().OfType<IMethodSymbol>().Where(m => m.IsOverride))
                for (var o = m.OverriddenMethod; o is not null; o = o.OverriddenMethod)
                    if (SymbolEqualityComparer.Default.Equals(o.OriginalDefinition, declaration.OriginalDefinition)) return m;
        return null;
    }

    /// <summary>The static type of the request or notification argument: the first one that is not a cancellation token.</summary>
    private static ITypeSymbol? Request(SemanticModel model, InvocationExpressionSyntax invocation, IMethodSymbol method)
    {
        if (method.Parameters.FirstOrDefault(p => !IsType(p.Type, "System.Threading", "CancellationToken")) is not { } parameter) return null;
        var arguments = invocation.ArgumentList.Arguments;
        var argument = arguments.FirstOrDefault(a => a.NameColon?.Name.Identifier.Text == parameter.Name)
            ?? (parameter.Ordinal < arguments.Count && arguments[parameter.Ordinal].NameColon is null ? arguments[parameter.Ordinal] : null);
        return argument is null ? null : model.GetTypeInfo(argument.Expression).Type;
    }
}
