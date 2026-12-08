using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// Entity-to-table mappings for EF Core and EF6. An explicit ToTable call or [Table] attribute wins over the DbSet convention.
/// EF Core names a convention table after the DbSet property, or after the entity when only a fluent Entity&lt;T&gt;() call registers it.
/// EF6 pluralizes the entity name unless the DbContext removes the pluralizing convention; the plural is inferred by a simple rule and
/// says so. A lightweight convention (modelBuilder.Types().Configure(c =&gt; c.ToTable(...))) names tables from the CLR type: a name built
/// from constants and <c>c.ClrType.Name</c> is evaluated; one built from <c>Helper(c.ClrType).Name</c> is taken as the entity's own name
/// and marked inferred, because the helper may map a type to another; anything else stays unresolved.
/// </summary>
public sealed class EntityFramework : IExtractor
{
    public string Id => "entity_framework";

    private sealed record Convention(ExtractionContext Context, INamedTypeSymbol Entity, string EntityId, INamedTypeSymbol DbContext, PropertyDeclarationSyntax? Property, string PropertyName, bool Ef6, SyntaxNode? Registration = null, bool Unbound = false)
    {
        public SyntaxNode Site => Property ?? Registration!;
        public string Rule => Property is null ? "entity_convention" : "dbset_convention";
    }

    private readonly List<Convention> conventions = [];
    private readonly HashSet<string> explicitlyMapped = new(StringComparer.Ordinal);
    // Contexts are keyed by qualified name: a context declared in one project and derived from in another is a different symbol in
    // each project's compilation when Roslyn retargets it, so symbol equality would miss the convention a base context registers.
    private readonly HashSet<string> unpluralizedContexts = new(StringComparer.Ordinal);
    private readonly HashSet<string> customConventionContexts = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Lightweight> lightweight = new(StringComparer.Ordinal);
    // A ToTable name that is not a constant by itself, read in Finish once every constructor call of the repository is known (#1127).
    private readonly List<(ExtractionContext Context, SemanticModel Model, string EntityId, InvocationExpressionSyntax Site, ExpressionSyntax Name, ExpressionSyntax? Schema, ITypeSymbol Entity)> pending = [];
    private readonly Dictionary<string, List<(SemanticModel Model, ObjectCreationExpressionSyntax Creation)>> creations = new(StringComparer.Ordinal);

    /// <summary>A lightweight convention's table name: literal parts around the entity name, an optional base type it applies to, and its schema.</summary>
    private sealed record Lightweight(string Prefix, string Suffix, string? Helper, string? Schema, string? SchemaUnknown, string? AppliesTo);

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                switch (node)
                {
                    case PropertyDeclarationSyntax property
                        when model.GetDeclaredSymbol(property) is IPropertySymbol { ContainingType: { } dbContext, Type: INamedTypeSymbol type, Name: var propertyName }
                             && (DbSetFlavor(type) ?? UnboundFlavor(type, dbContext)) is { } ef6 && type.TypeArguments[0] is INamedTypeSymbol entity && context.LocalIdOf(entity) is { } entityId:
                        Add(context, new Convention(context, entity, entityId, dbContext, property, propertyName, ef6, Unbound: type.TypeKind == TypeKind.Error));
                        break;
                    case ObjectCreationExpressionSyntax { ArgumentList.Arguments.Count: > 0 } creation when model.GetSymbolInfo(creation).Symbol is IMethodSymbol { MethodKind: MethodKind.Constructor } ctor && ctor.DeclaringSyntaxReferences.Length > 0:
                        if (!creations.TryGetValue(ctor.OriginalDefinition.ToDisplayString(), out var sites)) creations[ctor.OriginalDefinition.ToDisplayString()] = sites = [];
                        sites.Add((model, creation));
                        context.Trace?.Touch("efnew", ctor.OriginalDefinition.ToDisplayString());
                        break;
                    case AttributeSyntax attribute
                        when model.GetSymbolInfo(attribute).Symbol is IMethodSymbol { ContainingType: var attributeType } && IsType(attributeType, "System.ComponentModel.DataAnnotations.Schema", "TableAttribute")
                             && attribute.Parent?.Parent is TypeDeclarationSyntax declaration && model.GetDeclaredSymbol(declaration) is { } entity && context.LocalIdOf(entity) is { } entityId:
                    {
                        Explicit(context, (ITypeSymbol)entity);
                        var arguments = attribute.ArgumentList?.Arguments ?? default;
                        var name = arguments.FirstOrDefault(a => a.NameEquals is null) is { } first ? model.GetConstantValue(first.Expression).Value as string : null;
                        var schema = arguments.FirstOrDefault(a => a.NameEquals?.Name.Identifier.Text == "Schema") is { } s ? model.GetConstantValue(s.Expression).Value as string : null;
                        Map(context, entityId, attribute, name, schema, "Table", entity: (ITypeSymbol)entity);
                        break;
                    }
                    case InvocationExpressionSyntax invocation when model.GetSymbolInfo(invocation).Symbol is IMethodSymbol method && IsEf(method.ContainingNamespace):
                        if (method.Name == "Remove" && method.TypeArguments is [{ Name: "PluralizingTableNameConvention" }]
                            && model.GetEnclosingSymbol(invocation.SpanStart)?.ContainingType is { } owner)
                        {
                            unpluralizedContexts.Add(Key(owner));
                            context.Trace?.Touch("efctx", Key(owner));
                        }
                        // shortcut: only lightweight Types() conventions are seen; add Conventions.Add when a custom IStoreModelConvention shows up.
                        // A lightweight convention that never calls ToTable, such as one that only ignores properties, names no table.
                        else if (method is { Name: "Types", ContainingType.Name: "DbModelBuilder" } && model.GetEnclosingSymbol(invocation.SpanStart)?.ContainingType is { } configured && NamesTables(invocation))
                        {
                            customConventionContexts.Add(Key(configured));
                            context.Trace?.Touch("efctx", Key(configured));
                            if (LightweightTable(model, invocation, method) is { } naming) lightweight.TryAdd(Key(configured), naming);
                        }
                        else if (method is { Name: "Entity", Arity: 1, ContainingType.Name: "ModelBuilder" } && method.TypeArguments[0] is INamedTypeSymbol fluent && context.LocalIdOf(fluent) is { } fluentId
                                 && model.GetEnclosingSymbol(invocation.SpanStart)?.ContainingType is { } registrar && invocation.Parent is not MemberAccessExpressionSyntax)
                            // A bare builder.Entity<T>() registers an entity the context has no DbSet for; a chained call is a configuration, handled above or below.
                            Add(context, new Convention(context, fluent, fluentId, registrar, null, fluent.Name, false, invocation));
                        else if (method.Name == "ToTable" && BuilderEntity(Receiver(model, invocation, method)) is { } mapped && context.LocalIdOf(mapped) is { } mappedId)
                        {
                            Explicit(context, mapped);
                            var arguments = invocation.ArgumentList.Arguments;
                            var nameArgument = arguments.FirstOrDefault(a => a.NameColon?.Name.Identifier.Text is "name" or "tableName") ?? arguments.FirstOrDefault();
                            var schemaArgument = arguments.FirstOrDefault(a => a.NameColon?.Name.Identifier.Text is "schema" or "schemaName") ?? (arguments.Count > 1 && arguments[1].NameColon is null ? arguments[1] : null);
                            var name = nameArgument is null ? null : model.GetConstantValue(nameArgument.Expression).Value as string;
                            var schema = schemaArgument is null ? null : model.GetConstantValue(schemaArgument.Expression).Value as string;
                            if (name is null && nameArgument is not null) pending.Add((context, model, mappedId, invocation, nameArgument.Expression, schemaArgument?.Expression, mapped));
                            else Map(context, mappedId, invocation, name, schema, "ToTable", entity: mapped);
                        }
                        break;
                }
            }
        }
    }

    // A warm process follows an entity's mappings by its key ("ef"), a context's conventions by its own and its bases' keys ("efctx"), and
    // relates each convention's table to the file that registered it (#1196).
    private void Add(ExtractionContext context, Convention c)
    {
        conventions.Add(c);
        context.Trace?.Touch("ef", Key(c.Entity));
        if (c.Ef6) foreach (var t in BaseTypes(c.DbContext).Where(t => t.Locations.Any(l => l.IsInSource))) context.Trace?.Touch("efctx", Key(t));
        context.Trace?.Entry(("ef", conventions.Count - 1));
    }

    private void Explicit(ExtractionContext context, ITypeSymbol entity)
    {
        explicitlyMapped.Add(Key(entity));
        context.Trace?.Touch("ef", Key(entity));
    }

    public void Finish()
    {
        // An explicit mapping wins, then an entity's first DbSet, then its first bare Entity<T>(); each maps in the order it was registered.
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var maps = conventions.Where(c => !explicitlyMapped.Contains(Key(c.Entity))).OrderBy(c => c.Property is null).Where(c => seen.Add(Key(c.Entity))).ToHashSet<object>(ReferenceEqualityComparer.Instance);
        for (var i = 0; i < conventions.Count; i++)
        {
            var c = conventions[i];
            if (!maps.Contains(c)) continue;
            c.Context.Trace?.Enter(("ef", i));
            if (!c.Ef6) Map(c.Context, c.EntityId, c.Site, c.PropertyName, null, c.Rule, c.Unbound ? "the EF package is not restored, so DbSet<T> did not bind; matched by name on a context class" : null, c.Entity);
            else if (BaseTypes(c.DbContext).Select(Key).FirstOrDefault(customConventionContexts.Contains) is { } configured)
            {
                if (lightweight.GetValueOrDefault(configured) is { } n && (n.AppliesTo is null || BaseTypes(c.Entity).Select(Key).Contains(n.AppliesTo)))
                {
                    var notes = new List<string>();
                    if (n.Helper is not null) notes.Add($"the convention names the table after {n.Helper}(type).Name, taken here as the entity's own name; {n.Helper} may map a type to another, such as a base type");
                    if (n.SchemaUnknown is not null) notes.Add($"the schema comes from {n.SchemaUnknown}, which is not a compile-time constant");
                    Map(c.Context, c.EntityId, c.Site, n.Prefix + c.Entity.Name + n.Suffix, n.Schema, "custom_convention", notes.Count > 0 ? string.Join("; ", notes) : null, c.Entity);
                }
                else c.Context.Unresolved("maps_to", c.EntityId, c.Site, "outside_capability", Rule("custom_convention", "a convention the DbContext registers may name the table at runtime"));
            }
            else if (BaseTypes(c.DbContext).Select(Key).Any(unpluralizedContexts.Contains)) Map(c.Context, c.EntityId, c.Site, c.Entity.Name, null, c.Rule, entity: c.Entity);
            else Map(c.Context, c.EntityId, c.Site, Pluralize(c.Entity.Name), null, c.Rule, "EF6 pluralizes the entity name; the plural is inferred by a simple rule, so an irregular noun may differ", c.Entity);
        }
        // A name built from every constructor call of the repository relates to no one file: a warm process reads it again in a whole stage.
        if (pending.Count > 0) pending[0].Context.Trace?.Gathered();
        foreach (var p in pending)
        {
            var name = Evaluate(p.Context, p.Model, p.Name, 0);
            Map(p.Context, p.EntityId, p.Site, name, p.Schema is null ? null : Evaluate(p.Context, p.Model, p.Schema, 0), "ToTable", name is null ? null : "the name is built from a constructor argument; every call site in the repository passes the same constant", p.Entity);
        }
    }

    /// <summary>False only for a <c>Types().Configure(lambda)</c> whose lambda calls no ToTable; any other shape may name tables.</summary>
    private static bool NamesTables(InvocationExpressionSyntax types)
    {
        if (types.Parent is not MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Configure", Parent: InvocationExpressionSyntax call }) return true;
        if (call.ArgumentList.Arguments is not [{ Expression: LambdaExpressionSyntax lambda }]) return true;
        return lambda.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(i => InvocationName(i) == "ToTable");
    }

    /// <summary>The table naming of <c>Types().Configure(c =&gt; c.ToTable(name[, schema]))</c>, when the name is constants around the entity's CLR type name.</summary>
    private static Lightweight? LightweightTable(SemanticModel model, InvocationExpressionSyntax types, IMethodSymbol method)
    {
        if (types.Parent is not MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Configure" } configure || configure.Parent is not InvocationExpressionSyntax call
            || call.ArgumentList.Arguments is not [{ Expression: SimpleLambdaExpressionSyntax lambda }]) return null;
        var parameter = lambda.Parameter.Identifier.ValueText;
        var toTable = lambda.DescendantNodes().OfType<InvocationExpressionSyntax>().FirstOrDefault(i => i.Expression is MemberAccessExpressionSyntax { Name.Identifier.ValueText: "ToTable", Expression: IdentifierNameSyntax receiver } && receiver.Identifier.ValueText == parameter);
        if (toTable?.ArgumentList.Arguments is not { Count: > 0 } arguments) return null;
        string? helper = null;
        var parts = new List<string?>();
        if (!Parts(arguments[0].Expression)) return null;
        var at = parts.IndexOf(null);
        if (at < 0 || parts.Count(p => p is null) != 1) return null;
        var schemaExpression = arguments.Count > 1 ? arguments[1].Expression : null;
        var schema = schemaExpression is null ? null : Text(model, schemaExpression);
        return new Lightweight(string.Concat(parts.Take(at)), string.Concat(parts.Skip(at + 1)), helper, schema, schemaExpression is not null && schema is null ? schemaExpression.ToString() : null, method.TypeArguments.FirstOrDefault() is { } applies ? Key(applies) : null);

        // Literal parts as strings and the entity name as null; false when the expression is anything else.
        bool Parts(ExpressionSyntax e)
        {
            switch (e)
            {
                case ParenthesizedExpressionSyntax p: return Parts(p.Expression);
                case BinaryExpressionSyntax b when b.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddExpression): return Parts(b.Left) && Parts(b.Right);
                case InterpolatedStringExpressionSyntax s:
                    foreach (var c in s.Contents)
                        if (c is InterpolatedStringTextSyntax t) parts.Add(t.TextToken.ValueText);
                        else if (c is not InterpolationSyntax { AlignmentClause: null, FormatClause: null } i || !Parts(i.Expression)) return false;
                    return true;
                case MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Name", Expression: var type } when IsClrType(type):
                    parts.Add(null);
                    return true;
                case MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Name", Expression: InvocationExpressionSyntax mapped } when mapped.ArgumentList.Arguments.Any(a => IsClrType(a.Expression)):
                    helper = InvocationName(mapped);
                    parts.Add(null);
                    return true;
                default:
                    if (Text(model, e) is not { } literal) return false;
                    parts.Add(literal);
                    return true;
            }
        }

        bool IsClrType(ExpressionSyntax e) => e is MemberAccessExpressionSyntax { Name.Identifier.ValueText: "ClrType", Expression: IdentifierNameSyntax p } && p.Identifier.ValueText == parameter;
    }

    /// <summary>
    /// A string from constants, interpolation and concatenation, where a constructor parameter is the constant every <c>new</c> of that constructor passes, and a
    /// field is the single value a constructor or its initializer gives it. Null when anything else, or when call sites disagree.
    /// </summary>
    private string? Evaluate(ExtractionContext context, SemanticModel model, ExpressionSyntax e, int depth)
    {
        if (depth > 6) return null;
        if (model.GetConstantValue(e).Value is string constant) return constant;
        switch (e)
        {
            case ParenthesizedExpressionSyntax p: return Evaluate(context, model, p.Expression, depth);
            case BinaryExpressionSyntax b when b.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddExpression):
                return Evaluate(context, model, b.Left, depth) is { } l && Evaluate(context, model, b.Right, depth) is { } r ? l + r : null;
            case InterpolatedStringExpressionSyntax s:
                var text = new System.Text.StringBuilder();
                foreach (var c in s.Contents)
                    if (c is InterpolatedStringTextSyntax t) text.Append(t.TextToken.ValueText);
                    else if (c is InterpolationSyntax { AlignmentClause: null, FormatClause: null } i && Evaluate(context, model, i.Expression, depth + 1) is { } part) text.Append(part);
                    else return null;
                return text.ToString();
            case IdentifierNameSyntax or MemberAccessExpressionSyntax { Expression: ThisExpressionSyntax }:
                var read = model.GetSymbolInfo(e).Symbol;
                // A warm process runs the whole stage when a file read again constructs what this reads, or declares the field (#1196).
                if (read is IParameterSymbol { ContainingSymbol: IMethodSymbol { MethodKind: MethodKind.Constructor } constructor }) context.Trace?.Touch("efnew", constructor.OriginalDefinition.ToDisplayString());
                switch (read)
                {
                    case IParameterSymbol { ContainingSymbol: IMethodSymbol { MethodKind: MethodKind.Constructor } ctor } parameter when creations.TryGetValue(ctor.OriginalDefinition.ToDisplayString(), out var sites):
                        string? agreed = null;
                        foreach (var (siteModel, creation) in sites)
                        {
                            var arguments = creation.ArgumentList!.Arguments;
                            var argument = arguments.FirstOrDefault(a => a.NameColon?.Name.Identifier.Text == parameter.Name) ?? (parameter.Ordinal < arguments.Count && arguments[parameter.Ordinal].NameColon is null ? arguments[parameter.Ordinal] : null);
                            if (argument is null || Evaluate(context, siteModel, argument.Expression, depth + 1) is not { } value || (agreed is not null && agreed != value)) return null;
                            agreed = value;
                        }
                        return agreed;
                    case IFieldSymbol { IsConst: false } field when field.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is VariableDeclaratorSyntax declarator:
                        var tree = declarator.SyntaxTree;
                        if (context.PathOf(tree) is { } fieldPath) context.Trace?.Touch("effile", fieldPath);
                        if (!context.Trees.Contains(tree)) return null;
                        var fieldModel = context.Model(tree);
                        var values = new List<ExpressionSyntax>();
                        if (declarator.Initializer is { } initializer) values.Add(initializer.Value);
                        values.AddRange(tree.GetRoot().DescendantNodes().OfType<AssignmentExpressionSyntax>()
                            .Where(a => a.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) && fieldModel.GetEnclosingSymbol(a.SpanStart) is IMethodSymbol { MethodKind: MethodKind.Constructor }
                                && SymbolEqualityComparer.Default.Equals(fieldModel.GetSymbolInfo(a.Left).Symbol, field)).Select(a => a.Right));
                        return values.Count == 1 ? Evaluate(context, fieldModel, values[0], depth + 1) : null;
                }
                return null;
            default: return null;
        }
    }

    /// <summary>EF6's default table name, by the common English rules; irregular nouns are not modelled, and the mapping says so.</summary>
    internal static string Pluralize(string name) =>
        name.Length > 1 && name.EndsWith('y') && !"aeiou".Contains(char.ToLowerInvariant(name[^2])) ? name[..^1] + "ies"
        : name.EndsWith("s", StringComparison.Ordinal) || name.EndsWith("x", StringComparison.Ordinal) || name.EndsWith("z", StringComparison.Ordinal) || name.EndsWith("ch", StringComparison.Ordinal) || name.EndsWith("sh", StringComparison.Ordinal) ? name + "es"
        : name + "s";

    internal static void Map(ExtractionContext context, string entityId, SyntaxNode site, string? name, string? schema, string rule, string? inferred = null, ITypeSymbol? entity = null, string? columns = null)
    {
        if (name is null)
        {
            context.Unresolved("maps_to", entityId, site, "outside_capability", Rule(rule, "the table name is not a compile-time constant"));
            return;
        }
        var table = context.Declare("table", schema is null ? name : $"{schema}.{name}", site, name);
        var detail = Rule(rule);
        if (inferred is not null) detail["inferred"] = inferred;
        if (columns is not null) detail["columns"] = columns;
        else if (entity is not null) detail["columns"] = Columns(context, entity);
        context.Relate("maps_to", entityId, site, table, detail);
    }

    /// <summary>
    /// The columns of an entity as a JSON object of property name to column name, base class first (#612): each public readable property that is not
    /// [NotMapped], not a collection and not another class the repository declares (a navigation), named by [Column("name")] when it has one. Read from the
    /// attributes' syntax, so it needs no package. A column renamed in fluent configuration (HasColumnName) keeps its property name.
    /// </summary>
    private static string Columns(ExtractionContext context, ITypeSymbol entity)
    {
        var columns = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var type in BaseTypes(entity).Reverse())
            foreach (var property in type.GetMembers().OfType<IPropertySymbol>().Where(p => !p.IsStatic && !p.IsIndexer && p.GetMethod is not null && Scalar(context, p.Type)))
            {
                var attributes = property.DeclaringSyntaxReferences.Select(r => r.GetSyntax()).OfType<PropertyDeclarationSyntax>().SelectMany(d => d.AttributeLists).SelectMany(l => l.Attributes)
                    .GroupBy(a => a.Name.ToString().Split('.')[^1].Replace("Attribute", ""), StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.First(), StringComparer.Ordinal);
                if (!attributes.ContainsKey("NotMapped")) columns[property.Name] = attributes.GetValueOrDefault("Column")?.ArgumentList?.Arguments.FirstOrDefault() is { Expression: LiteralExpressionSyntax { Token.Value: string named } } ? named : property.Name;
            }
        return System.Text.Json.JsonSerializer.Serialize(columns);
    }

    internal static bool Scalar(ExtractionContext context, ITypeSymbol type)
    {
        if (type.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T) type = ((INamedTypeSymbol)type).TypeArguments[0];
        return type switch
        {
            IArrayTypeSymbol array => array.ElementType.SpecialType == SpecialType.System_Byte,
            { SpecialType: SpecialType.System_String } => true,
            { TypeKind: TypeKind.Enum } => true,
            // A generic type that does not bind (a missing package) over an entity is a collection of entities.
            IErrorTypeSymbol and INamedTypeSymbol unbound => !unbound.TypeArguments.Any(t => context.LocalIdOf(t) is not null),
            _ => !type.AllInterfaces.Any(i => i.SpecialType == SpecialType.System_Collections_IEnumerable) && context.LocalIdOf(type) is null,
        };
    }

    /// <summary>
    /// Without the package nothing binds, so a <c>DbSet&lt;T&gt;</c> property of a class named *Context, or one with a base class named DbContext,
    /// is taken as an EF Core DbSet by name (false), and its table is inferred. Any other class keeps no mapping.
    /// </summary>
    private static bool? UnboundFlavor(INamedTypeSymbol type, INamedTypeSymbol owner) =>
        type is { TypeKind: TypeKind.Error, Name: "DbSet" or "IDbSet", TypeArguments.Length: 1 } && (owner.Name.EndsWith("Context", StringComparison.Ordinal) || BaseTypes(owner).Any(t => t.Name == "DbContext")) ? false : null;

    /// <summary>True for an EF6 DbSet, false for an EF Core one, null for anything else.</summary>
    private static bool? DbSetFlavor(INamedTypeSymbol type) => type.OriginalDefinition switch
    {
        { Name: "DbSet" or "IDbSet", Arity: 1 } t when Namespace(t) == "System.Data.Entity" => true,
        { Name: "DbSet", Arity: 1 } t when Namespace(t) == "Microsoft.EntityFrameworkCore" => false,
        _ => null,
    };

    private static ITypeSymbol? Receiver(SemanticModel model, InvocationExpressionSyntax invocation, IMethodSymbol method) =>
        invocation.Expression is MemberAccessExpressionSyntax access ? model.GetTypeInfo(access.Expression).Type
        : method.ReducedFrom is not null ? method.ReceiverType
        : model.GetEnclosingSymbol(invocation.SpanStart)?.ContainingType;

    /// <summary>The entity of an EntityTypeBuilder&lt;T&gt; or EntityTypeConfiguration&lt;T&gt;, found through base types.</summary>
    private static INamedTypeSymbol? BuilderEntity(ITypeSymbol? type) =>
        BaseTypes(type).OfType<INamedTypeSymbol>().FirstOrDefault(t => t is { Name: "EntityTypeBuilder" or "EntityTypeConfiguration", Arity: 1 } && IsEf(t.ContainingNamespace))
            ?.TypeArguments[0] as INamedTypeSymbol;

    private static string Key(ITypeSymbol type) => DeclarationIndex.Qualified(type.OriginalDefinition);

    private static bool IsEf(INamespaceSymbol? ns) => ns?.ToDisplayString() is { } s && (s.StartsWith("Microsoft.EntityFrameworkCore", StringComparison.Ordinal) || s.StartsWith("System.Data.Entity", StringComparison.Ordinal));
}
