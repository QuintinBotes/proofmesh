using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// A message bus that runs a handler by convention (Wolverine and its like, #1009): a class named *Handler, or one implementing a marker IHandler of the message,
/// handles the message type that is the first parameter of its Handle, HandleAsync or Consume method (static or instance). An InvokeAsync, SendAsync or PublishAsync
/// call on a bus type (a name ending in Bus, or IMessageContext, IMessagePublisher, IMessageSender) whose message argument has a statically known class or struct type
/// dispatches to those handlers, as MediatR's Send does (the dispatch is settled with MediatR's, in its Finish).
/// </summary>
public sealed class ConventionBus(DeclaredClients? declared = null) : IExtractor
{
    public string Id => "convention-bus";

    private static readonly HashSet<string> HandlerMethods = ["Handle", "HandleAsync", "Consume"];
    private static readonly HashSet<string> BusMethods = ["InvokeAsync", "SendAsync", "PublishAsync", "Invoke", "Send", "Publish"];
    private static readonly HashSet<string> BusTypes = ["IMessageContext", "IMessagePublisher", "IMessageSender", "IMessageDispatcher"];

    public void Extract(ExtractionContext context)
    {
        var registry = context.Dispatches;
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                switch (node)
                {
                    case TypeDeclarationSyntax declaration when model.GetDeclaredSymbol(declaration) is INamedTypeSymbol { IsAbstract: false } type && context.LocalIdOf(type) is { } handlerId:
                        var marked = type.AllInterfaces.Where(i => i.Name == "IHandler" && i.TypeArguments.Length == 1).Select(i => i.TypeArguments[0]).ToList();
                        var byName = type.Name.EndsWith("Handler", StringComparison.Ordinal);
                        if (!byName && marked.Count == 0) break;
                        foreach (var method in type.GetMembers().OfType<IMethodSymbol>())
                        {
                            if (method.MethodKind != MethodKind.Ordinary || !HandlerMethods.Contains(method.Name) || method.Parameters.FirstOrDefault()?.Type is not INamedTypeSymbol { TypeKind: TypeKind.Class or TypeKind.Struct } message
                                || (!byName && !marked.Any(m => SymbolEqualityComparer.Default.Equals(m, message)))
                                || context.LocalIdOf(message) is not { } requestId || context.LocalIdOf(method) is not { } methodId) continue;
                            // MediatR's rule has already read a class that implements its handler interfaces; its Handle method is the one a mediator calls.
                            if (registry.Handlers.TryGetValue(requestId, out var already) && already.Contains(handlerId)) continue;
                            context.Relate("handles", handlerId, declaration, requestId, Rule("convention-handler"));
                            if (!registry.Handlers.TryGetValue(requestId, out var known)) registry.Handlers[requestId] = known = [];
                            if (!known.Contains(handlerId)) known.Add(handlerId);
                            if (!registry.HandleMethods.TryGetValue(requestId, out var methods)) registry.HandleMethods[requestId] = methods = [];
                            methods.Add(methodId);
                        }
                        break;
                    case InvocationExpressionSyntax invocation when BusMethods.Contains(InvocationName(invocation))
                        && invocation.ArgumentList.Arguments.Count > 0 && model.GetSymbolInfo(invocation).Symbol is IMethodSymbol { ContainingType: { } bus } method
                        && Namespace(method) != "MediatR" && declared?.Covers(method) != true && (bus.Name.EndsWith("Bus", StringComparison.Ordinal) || BusTypes.Contains(bus.Name))
                        && context.OwnerOf(invocation) is { } caller:
                        context.Dispatch(caller, invocation, model.GetTypeInfo(invocation.ArgumentList.Arguments[0].Expression).Type, method.Name);
                        break;
                }
            }
        }
    }
}
