using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// linq2db entity-to-table mappings (#801): a class with <c>[Table]</c> (LinqToDB.Mapping) maps to the table its <c>Name</c> (or first argument) gives, or to its
/// own name when it gives none, as linq2db does. Its columns are the properties marked <c>[Column]</c> (or every scalar property when the table says
/// <c>IsColumnAttributeRequired = false</c>), except <c>[NotColumn]</c> and <c>IsColumn = false</c>, named by <c>[Column("x")]</c> or <c>Name = "x"</c>.
/// When the package is missing the attribute does not bind: a <c>[Table]</c> in a file that imports <c>LinqToDB</c> is matched by name and marked inferred.
/// Not followed: fluent mapping (<c>FluentMappingBuilder</c>), a table name that is not a constant, a class with no <c>[Table]</c> that is only reached through <c>GetTable&lt;T&gt;()</c>.
/// </summary>
public sealed class Linq2DbMapping : IExtractor
{
    public string Id => "linq2db_mapping";

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var root = tree.GetRoot();
            var model = context.Model(tree);
            var imported = root.DescendantNodes().OfType<UsingDirectiveSyntax>().Any(u => u.Name?.ToString().StartsWith("LinqToDB", StringComparison.Ordinal) == true);
            foreach (var attribute in root.DescendantNodes().OfType<AttributeSyntax>().Where(a => a.Name.ToString().Split('.')[^1] is "Table" or "TableAttribute"))
            {
                if (attribute.Parent?.Parent is not ClassDeclarationSyntax declaration || model.GetDeclaredSymbol(declaration) is not INamedTypeSymbol entity || context.LocalIdOf(entity) is not { } id) continue;
                var symbol = model.GetSymbolInfo(attribute).Symbol;
                var bound = symbol is IMethodSymbol { ContainingType: var type } && IsType(type, "LinqToDB.Mapping", "TableAttribute");
                if (!bound && !(symbol is null && (imported || attribute.Name.ToString().Contains("LinqToDB", StringComparison.Ordinal)))) continue;
                var arguments = attribute.ArgumentList?.Arguments ?? default;
                var named = arguments.FirstOrDefault(a => a.NameEquals is null || a.NameEquals.Name.Identifier.Text == "Name");
                var name = named is null ? entity.Name : Text(model, named.Expression);
                var schema = arguments.FirstOrDefault(a => a.NameEquals?.Name.Identifier.Text == "Schema") is { } s ? Text(model, s.Expression) : null;
                var optional = arguments.Any(a => a.NameEquals?.Name.Identifier.Text == "IsColumnAttributeRequired" && a.Expression is LiteralExpressionSyntax { Token.Value: false });
                EntityFramework.Map(context, id, attribute, name, schema, "linq2db_table", bound ? null : "the LinqToDB package is not restored, so [Table] did not bind; matched by name beside a using of LinqToDB",
                    entity, Columns(context, entity, optional));
            }
        }
    }

    private static string Columns(ExtractionContext context, ITypeSymbol entity, bool optional)
    {
        var columns = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var type in BaseTypes(entity).Reverse())
            foreach (var property in type.GetMembers().OfType<IPropertySymbol>().Where(p => !p.IsStatic && !p.IsIndexer && p.GetMethod is not null && EntityFramework.Scalar(context, p.Type)))
            {
                var attributes = property.DeclaringSyntaxReferences.Select(r => r.GetSyntax()).OfType<PropertyDeclarationSyntax>().SelectMany(d => d.AttributeLists).SelectMany(l => l.Attributes)
                    .GroupBy(a => a.Name.ToString().Split('.')[^1].Replace("Attribute", ""), StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.First(), StringComparer.Ordinal);
                if (attributes.ContainsKey("NotColumn") || (!optional && !attributes.ContainsKey("Column"))) continue;
                var arguments = attributes.GetValueOrDefault("Column")?.ArgumentList?.Arguments ?? default;
                if (arguments.Any(a => a.NameEquals?.Name.Identifier.Text == "IsColumn" && a.Expression is LiteralExpressionSyntax { Token.Value: false })) continue;
                columns[property.Name] = arguments.FirstOrDefault(a => a.NameEquals is null || a.NameEquals.Name.Identifier.Text == "Name") is { Expression: LiteralExpressionSyntax { Token.Value: string name } } ? name : property.Name;
            }
        return System.Text.Json.JsonSerializer.Serialize(columns);
    }
}
