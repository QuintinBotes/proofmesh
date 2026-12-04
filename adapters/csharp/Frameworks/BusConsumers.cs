using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// A message bus from an external package (MassTransit and its like, #1042) finds its consumers by assembly scanning: a class implementing a generic IConsumer of a message,
/// with a Consume method, handles that message and is a job the bus runs; a class deriving from an external generic *Definition base (ConsumerDefinition of a consumer) is run by the bus too.
/// An interface or base the repository declares is not read, and nopCommerce's IConsumer is MediatR's rule. The types are matched by name so an unresolved package reads the same.
/// </summary>
public sealed class BusConsumers : IExtractor
{
    public string Id => "bus-consumers";

    private static bool External(INamedTypeSymbol type, ExtractionContext context) => type.TypeKind == TypeKind.Error || context.LocalIdOf(type.OriginalDefinition) is null;

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var declaration in tree.GetRoot().DescendantNodes().OfType<ClassDeclarationSyntax>())
            {
                if (declaration.BaseList is not { } list || model.GetDeclaredSymbol(declaration) is not INamedTypeSymbol { IsAbstract: false } type || context.LocalIdOf(type) is not { } typeId) continue;
                foreach (var baseType in list.Types)
                {
                    if (model.GetTypeInfo(baseType.Type).Type is not INamedTypeSymbol reached) continue;
                    var consumer = Supertypes(reached).OfType<INamedTypeSymbol>().FirstOrDefault(i => i.Name == "IConsumer" && i.TypeArguments.Length == 1 && Namespace(i) != "Nop.Services.Events" && External(i, context));
                    if (consumer is not null && type.GetMembers("Consume").OfType<IMethodSymbol>().Any(m => m.MethodKind == MethodKind.Ordinary))
                    {
                        if (context.LocalIdOf(consumer.TypeArguments[0]) is { } messageId) context.Relate("handles", typeId, baseType, messageId, Rule("bus-consumer"));
                    }
                    else if (!BaseTypes(reached).OfType<INamedTypeSymbol>().Any(b => b.Name.EndsWith("Definition", StringComparison.Ordinal) && b.TypeArguments.Length > 0 && External(b, context))) continue;
                    var job = context.Declare("job", DeclarationIndex.Qualified(type), baseType, type.Name);
                    context.Relate("runs", job, baseType, typeId, Rule("bus-consumer"));
                    break;
                }
            }
        }
    }
}
