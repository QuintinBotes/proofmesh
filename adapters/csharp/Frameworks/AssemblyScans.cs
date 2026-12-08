using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// Registration by scanning an assembly (#1128): <c>assembly.GetTypes()</c> and its relatives, a Scrutor <c>FromAssemblyOf</c> scan, MediatR or Mediator assembly
/// registration, and a call that hands an assembly (or marker types, or an assembly list) to a library or a helper that scans it. No call or reference names the classes
/// such a scan finds, so each site is an unresolved <c>registered_as</c> on its owner, with the assemblies it scans when they can be read: <c>typeof(X).Assembly</c>,
/// <c>Assembly.GetAssembly(typeof(X))</c>, a static <c>X.Assembly</c>, the executing assembly, and for a variable the <c>typeof</c> markers in the same member.
/// The filter is read where it has a common shape (a base type or interface by IsAssignableFrom, IsAssignableTo, IsSubclassOf, GetInterfaces().Contains or Any, a name
/// suffix, Scrutor AddClasses and AssignableTo, MediatR's handler interfaces): then only the classes of the scanned assemblies that match it (or whose base types do not bind,
/// so may match) get an <c>assembly_scan_match</c> record. A filter that cannot be read leaves every class of the scanned assemblies possible. A helper that takes the
/// assembly as a parameter is not a scan site itself; its call sites carry the assemblies, and the helper's filter.
/// </summary>
public sealed class AssemblyScans : IExtractor
{
    public string Id => "assembly_scans";

    private static readonly HashSet<string> ReflectionMethods = ["GetTypes", "GetExportedTypes"], ReflectionProperties = ["DefinedTypes", "ExportedTypes"];
    private static readonly HashSet<string> ScrutorMethods = ["FromAssemblyOf", "FromAssemblies", "FromAssemblyDependencies", "FromCallingAssembly", "FromEntryAssembly", "FromApplicationDependencies", "FromDependencyContext"];
    private static readonly HashSet<string> MediatorMethods = ["RegisterServicesFromAssembly", "RegisterServicesFromAssemblies", "RegisterServicesFromAssemblyContaining", "AddMediatR", "AddMediator"];
    private static readonly HashSet<string> Chain = ["Where", "Count", "Any", "First", "FirstOrDefault", "Single", "SingleOrDefault", "Last", "LastOrDefault", "Select", "ToList", "ToArray", "ToHashSet", "AsEnumerable", "OrderBy", "Distinct", "SelectMany"];
    private static readonly HashSet<string> Selecting = ["Where", "Count", "Any", "First", "FirstOrDefault", "Single", "SingleOrDefault", "Last", "LastOrDefault"];
    // The handler interfaces MediatR and Mediator register from an assembly, by namespace, name and arity.
    private static readonly string[] HandlerKeys =
    [
        "MediatR.IRequestHandler`2", "MediatR.IRequestHandler`1", "MediatR.INotificationHandler`1", "MediatR.IStreamRequestHandler`2", "MediatR.IRequestPreProcessor`1", "MediatR.IRequestPostProcessor`2",
        "MediatR.IRequestExceptionHandler`3", "MediatR.IRequestExceptionAction`2", "MediatR.IPipelineBehavior`2", "MediatR.IStreamPipelineBehavior`2",
        "Mediator.IRequestHandler`2", "Mediator.INotificationHandler`1", "Mediator.IStreamRequestHandler`2", "Mediator.ICommandHandler`2", "Mediator.ICommandHandler`1", "Mediator.IQueryHandler`2",
        "Mediator.IStreamQueryHandler`2", "Mediator.IStreamCommandHandler`2",
    ];

    private sealed record Scan(ExtractionContext Context, SyntaxNode Node, string Owner, string What, HashSet<string> Assemblies, HashSet<string>? Atoms, string? ViaMethod);
    private sealed record Declared(ExtractionContext Context, INamedTypeSymbol Type, string Id);

    private readonly List<Scan> scans = [];
    private readonly List<Declared> classes = [];
    // A scan inside a helper whose assembly is a parameter: the filter it reads (null: unrestricted), or the helper it hands the parameter on to.
    private readonly Dictionary<string, List<(HashSet<string>? Atoms, string? Via)>> helpers = new(StringComparer.Ordinal);
    // The scans (true) and classes (false) by index, in the order they were read.
    private readonly List<(bool Scan, int At)> read = [];

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                if (node is BaseTypeDeclarationSyntax and not InterfaceDeclarationSyntax and not EnumDeclarationSyntax && model.GetDeclaredSymbol(node) is INamedTypeSymbol type && context.LocalIdOf(type) is not null)
                {
                    classes.Add(new Declared(context, type, context.LocalIdOf(type)!));
                    read.Add((false, classes.Count - 1));
                    // A warm process reads a class with every scan of its assembly, and relates its matches to the class's file (#1196).
                    context.Trace?.Touch("gather?", $"scan#{type.ContainingAssembly?.Name}");
                    context.Trace?.Entry(("class", classes.Count - 1));
                    continue;
                }
                ExpressionSyntax? receiver = null;
                var scope = new HashSet<string>(StringComparer.Ordinal);
                var what = "";
                HashSet<string>? atoms = null;
                string? via = null;
                switch (node)
                {
                    case InvocationExpressionSyntax invocation:
                        var method = model.GetSymbolInfo(invocation).Symbol as IMethodSymbol;
                        var name = InvocationName(invocation);
                        if (ReflectionMethods.Contains(name) && method?.ContainingType is { Name: "Assembly", ContainingNamespace.Name: "Reflection" } && invocation.Expression is MemberAccessExpressionSyntax access)
                        {
                            receiver = access.Expression;
                            what = $"{name}()";
                            atoms = ReflectionFilter(model, invocation);
                        }
                        else if (ScrutorMethods.Contains(name) && (method is null || method.ContainingNamespace?.ToDisplayString().StartsWith("Scrutor", StringComparison.Ordinal) == true))
                        {
                            what = $"Scrutor {name}";
                            if (GenericMarker(model, invocation) is { } fromMarker) scope.Add(fromMarker);
                            else if (name == "FromCallingAssembly") scope.Add(context.Project.Name);
                            else foreach (var a in invocation.ArgumentList.Arguments) Read(model, a.Expression, scope);
                            atoms = ScrutorFilter(model, invocation);
                        }
                        else if (MediatorMethods.Contains(name) && GenericMarker(model, invocation) is { } containing)
                        {
                            what = name;
                            scope.Add(containing);
                            atoms = new HashSet<string>(HandlerKeys.Select(k => "a:" + k), StringComparer.Ordinal);
                        }
                        else if (name != "GetAssembly" && (method is null || (method.ContainingNamespace?.ToDisplayString() is { } ns && ns != "System" && !ns.StartsWith("System.", StringComparison.Ordinal))) && HandsAssembly(model, invocation, method) is { } handed)
                        {
                            what = $"{name}({handed})";
                            foreach (var a in invocation.ArgumentList.Arguments) Read(model, a.Expression, scope);
                            if (MediatorMethods.Contains(name) && (method is null || method.DeclaringSyntaxReferences.Length == 0)) atoms = new HashSet<string>(HandlerKeys.Select(k => "a:" + k), StringComparer.Ordinal);
                            else via = method is not null ? MethodKey(method) : "name:" + name;
                        }
                        else continue;
                        break;
                    case MemberAccessExpressionSyntax { Name.Identifier.ValueText: var property } propertyAccess when ReflectionProperties.Contains(property)
                        && model.GetSymbolInfo(propertyAccess).Symbol is IPropertySymbol { ContainingType: { Name: "Assembly", ContainingNamespace.Name: "Reflection" } }:
                        receiver = propertyAccess.Expression;
                        what = property;
                        atoms = ReflectionFilter(model, propertyAccess);
                        break;
                    default: continue;
                }
                if (receiver is not null) Read(model, receiver, scope);
                var owner = context.OwnerOf(node)!;
                // The assembly is a parameter of the enclosing method: the call sites name it, and this site gives them its filter.
                var assemblyParts = receiver is not null ? [receiver] : node is InvocationExpressionSyntax call ? call.ArgumentList.Arguments.Select(a => a.Expression).ToList() : [];
                if (node.Ancestors().OfType<MethodDeclarationSyntax>().FirstOrDefault() is { } enclosing && model.GetDeclaredSymbol(enclosing) is IMethodSymbol helper && assemblyParts.Any(x => UsesParameter(model, x, helper)))
                {
                    // Also by name: a call whose method did not bind (a project outside the index) still finds its helper's filter.
                    foreach (var key in new[] { MethodKey(helper), "name:" + helper.Name })
                    {
                        if (!helpers.TryGetValue(key, out var list)) helpers[key] = list = [];
                        list.Add((atoms, via));
                        // The scans that hand their assembly to the helper read its filter (#1196).
                        context.Trace?.Touch("gather+", $"scanvia#{key}\0{Content(atoms)}\u0001{via}");
                    }
                    if (via is not null) context.Trace?.Touch("gather?", $"scanvia#{via}");
                    continue;
                }
                scans.Add(new Scan(context, node, owner, what, scope, atoms, via));
                read.Add((true, scans.Count - 1));
                if (via is not null) context.Trace?.Touch("gather?", $"scanvia#{via}");
                context.Trace?.Entry(("scan", scans.Count - 1));
            }
        }
    }

    public void Finish()
    {
        var resolved = scans.Select(s => s.ViaMethod is null ? s.Atoms : Resolve(s.ViaMethod, 0)).ToList();
        foreach (var (isScan, i) in read)
        {
            if (!isScan)
            {
                Match(classes[i], i, resolved);
                continue;
            }
            var (scan, atoms) = (scans[i], resolved[i]);
            scan.Context.Trace?.Enter(("scan", i));
            // What the scan finds in each assembly, so a warm process reads that assembly's classes again when it changes (#1196).
            foreach (var assembly in scan.Assemblies) scan.Context.Trace?.Touch("gather+", $"scan#{assembly}\0{scan.What}\u0001{Content(atoms)}");
            var detail = new Dictionary<string, string>
            {
                ["rule"] = "assembly_scan",
                ["why"] = "classes found by scanning an assembly are registered at run time, so no call or reference names them",
                ["scan"] = scan.What,
                ["assemblies"] = string.Join(";", scan.Assemblies.Order(StringComparer.Ordinal)),
            };
            if (atoms is not null && scan.Assemblies.Count > 0) detail["filter"] = Describe(atoms);
            scan.Context.Unresolved("registered_as", scan.Owner, scan.Node, "outside_capability", detail);
        }
    }

    /// <summary>The scans a class matches, related to the class's file in the order of the scans.</summary>
    private void Match(Declared c, int at, List<HashSet<string>?> resolved)
    {
        c.Context.Trace?.Enter(("class", at));
        for (var i = 0; i < scans.Count; i++)
        {
            var (scan, atoms) = (scans[i], resolved[i]);
            if (atoms is null || c.Type.ContainingAssembly is not { } assembly || !scan.Assemblies.Contains(assembly.Name) || !Matches(c.Type, atoms)) continue;
            // Sourced on the class, so the records of one scan are not one relationship.
            scan.Context.Unresolved("registered_as", c.Id, scan.Node, "outside_capability", new Dictionary<string, string>
            {
                ["rule"] = "assembly_scan_match", ["scan"] = scan.What, ["filter"] = Describe(atoms),
                ["at"] = $"{scan.Context.PathOf(scan.Node.SyntaxTree)}:{scan.Node.GetLocation().GetLineSpan().StartLinePosition.Line + 1}",
            });
        }
    }

    private static string Content(HashSet<string>? atoms) => atoms is null ? "\u0002" : string.Join(",", atoms.Order(StringComparer.Ordinal));

    private HashSet<string>? Resolve(string key, int depth)
    {
        if (depth > 4 || !helpers.TryGetValue(key, out var entries) || entries.Count == 0) return null;
        var all = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (atoms, via) in entries)
        {
            var found = via is null ? atoms : Resolve(via, depth + 1);
            if (found is null) return null;
            all.UnionWith(found);
        }
        return all;
    }

    /// <summary>The assembly of the type argument of a call such as <c>FromAssemblyOf&lt;T&gt;()</c>, read from the syntax so it needs no package.</summary>
    private static string? GenericMarker(SemanticModel model, InvocationExpressionSyntax invocation) =>
        (invocation.Expression as MemberAccessExpressionSyntax)?.Name is GenericNameSyntax { TypeArgumentList.Arguments: [var argument] } && model.GetTypeInfo(argument).Type is { TypeKind: not TypeKind.Error } type ? type.ContainingAssembly?.Name : null;

    private static string MethodKey(IMethodSymbol method) => (method.ReducedFrom ?? method).OriginalDefinition.ToDisplayString();

    private static string Describe(HashSet<string> atoms) => string.Join(", ", atoms.Order(StringComparer.Ordinal).Select(a => a.StartsWith("s:", StringComparison.Ordinal) ? $"name ends with {a[2..]}" : $"assignable to {a[2..].Split('.')[^1].Replace("`", "<") + (a.Contains('`') ? ">" : "")}"));

    /// <summary>A class matches when a supertype or the name fits an atom; a class with a base type that does not bind may match.</summary>
    private static bool Matches(INamedTypeSymbol type, HashSet<string> atoms)
    {
        var supers = BaseTypes(type).Concat(type.AllInterfaces).ToList();
        if (supers.Any(t => t.TypeKind == TypeKind.Error)) return true;
        return atoms.Any(a => a.StartsWith("s:", StringComparison.Ordinal) ? type.Name.EndsWith(a[2..], StringComparison.Ordinal) : supers.OfType<INamedTypeSymbol>().Any(t => TypeKey(t) == a[2..]));
    }

    private static string TypeKey(ITypeSymbol type) => type.OriginalDefinition is INamedTypeSymbol n ? $"{n.ContainingNamespace?.ToDisplayString()}.{n.Name}" + (n.Arity > 0 ? $"`{n.Arity}" : "") : type.Name;

    // ---- filters: null means unrestricted (every class stays possible) ----

    private static HashSet<string>? And(HashSet<string>? a, HashSet<string>? b) => a is null ? b : b is null ? a : a;
    private static HashSet<string>? Or(HashSet<string>? a, HashSet<string>? b) => a is null || b is null ? null : [.. a, .. b];

    /// <summary>The lambdas of the Where, Count, Any... calls chained onto the scan expression, all of which must hold.</summary>
    private static HashSet<string>? ReflectionFilter(SemanticModel model, SyntaxNode scan)
    {
        HashSet<string>? result = null;
        SyntaxNode current = scan;
        while (current.Parent is MemberAccessExpressionSyntax { Parent: InvocationExpressionSyntax call } member && member.Expression == current && Chain.Contains(InvocationName(call)))
        {
            if (Selecting.Contains(InvocationName(call)) && call.ArgumentList.Arguments.FirstOrDefault()?.Expression is LambdaExpressionSyntax lambda) result = And(result, FromLambda(model, lambda));
            current = call;
        }
        return result;
    }

    /// <summary>Scrutor: the AddClasses(...) call, and its AssignableTo and Where, chained onto the FromAssembly call.</summary>
    private static HashSet<string>? ScrutorFilter(SemanticModel model, SyntaxNode from)
    {
        HashSet<string>? result = null;
        SyntaxNode current = from;
        var sawClasses = false;
        while (current.Parent is MemberAccessExpressionSyntax { Parent: InvocationExpressionSyntax call } member && member.Expression == current)
        {
            var name = InvocationName(call);
            if (name == "AddClasses")
            {
                sawClasses = true;
                if (call.ArgumentList.Arguments.FirstOrDefault()?.Expression is LambdaExpressionSyntax lambda) result = And(result, FromLambda(model, lambda));
            }
            else if (name == "Where" && call.ArgumentList.Arguments.FirstOrDefault()?.Expression is LambdaExpressionSyntax whereLambda) result = And(result, FromLambda(model, whereLambda));
            current = call;
        }
        return sawClasses ? result : null;
    }

    private static HashSet<string>? FromLambda(SemanticModel model, LambdaExpressionSyntax lambda)
    {
        var parameter = lambda switch { SimpleLambdaExpressionSyntax s => s.Parameter.Identifier.Text, ParenthesizedLambdaExpressionSyntax { ParameterList.Parameters: [var p] } => p.Identifier.Text, _ => null };
        return parameter is null || lambda.ExpressionBody is not { } body ? null : Eval(model, body, parameter);
    }

    private static HashSet<string>? Eval(SemanticModel model, ExpressionSyntax e, string p)
    {
        switch (e)
        {
            case ParenthesizedExpressionSyntax paren: return Eval(model, paren.Expression, p);
            case BinaryExpressionSyntax b when b.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.LogicalAndExpression): return And(Eval(model, b.Left, p), Eval(model, b.Right, p));
            case BinaryExpressionSyntax b when b.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.LogicalOrExpression): return Or(Eval(model, b.Left, p), Eval(model, b.Right, p));
            case InvocationExpressionSyntax call:
                var name = InvocationName(call);
                var arguments = call.ArgumentList.Arguments;
                var target = (call.Expression as MemberAccessExpressionSyntax)?.Expression;
                bool IsParameter(ExpressionSyntax? x) => x is IdentifierNameSyntax id && id.Identifier.Text == p;
                HashSet<string>? Atom(ITypeSymbol? t) => t is null || t.TypeKind == TypeKind.Error ? null : ["a:" + TypeKey(t)];
                HashSet<string>? OfTypeOf(ExpressionSyntax? x) => x is TypeOfExpressionSyntax typeOf ? Atom(model.GetTypeInfo(typeOf.Type).Type) : null;
                switch (name)
                {
                    case "IsAssignableFrom" when target is TypeOfExpressionSyntax && arguments.Count == 1 && IsParameter(arguments[0].Expression): return OfTypeOf(target);
                    case "IsAssignableTo" or "IsSubclassOf" when IsParameter(target) && arguments.Count == 1: return OfTypeOf(arguments[0].Expression);
                    case "Contains" when target is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name.Identifier.ValueText: "GetInterfaces", Expression: var owner } } && IsParameter(owner) && arguments.Count == 1: return OfTypeOf(arguments[0].Expression);
                    case "Any" or "Exists" when target is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name.Identifier.ValueText: "GetInterfaces", Expression: var owner2 } } && IsParameter(owner2)
                        && arguments.Count == 1 && arguments[0].Expression is LambdaExpressionSyntax inner:
                        HashSet<string>? union = null;
                        foreach (var typeOf in inner.DescendantNodes().OfType<TypeOfExpressionSyntax>())
                        {
                            var atom = Atom(model.GetTypeInfo(typeOf.Type).Type);
                            if (atom is null) return null;
                            union = union is null ? atom : [.. union, .. atom];
                        }
                        return union;
                    case "EndsWith" when target is MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Name" or "FullName", Expression: var named } && IsParameter(named)
                        && arguments.Count > 0 && arguments[0].Expression is LiteralExpressionSyntax { Token.Value: string suffix }: return ["s:" + suffix];
                    case "AssignableTo" when call.Expression is MemberAccessExpressionSyntax { Name: GenericNameSyntax { TypeArgumentList.Arguments: [var generic] } } access:
                        return And(Atom(model.GetTypeInfo(generic).Type), EvalScrutorTarget(model, access.Expression, p));
                    case "AssignableTo" when arguments.Count == 1: return And(OfTypeOf(arguments[0].Expression), EvalScrutorTarget(model, target, p));
                    case "Where" when arguments.Count == 1 && arguments[0].Expression is LambdaExpressionSyntax whereLambda: return And(FromLambda(model, whereLambda), EvalScrutorTarget(model, target, p));
                    case "AssignableToAny" when arguments.Count > 0:
                        HashSet<string>? any = [];
                        foreach (var a in arguments) { var one = OfTypeOf(a.Expression); if (one is null) return null; any.UnionWith(one); }
                        return any;
                }
                return null;
            default: return null;
        }
    }

    /// <summary>A Scrutor selector chain <c>c.AssignableTo&lt;I&gt;().Where(...)</c>: the filter of what precedes the call.</summary>
    private static HashSet<string>? EvalScrutorTarget(SemanticModel model, ExpressionSyntax? target, string p) => target is InvocationExpressionSyntax inv ? Eval(model, inv, p) : null;

    private static bool UsesParameter(SemanticModel model, SyntaxNode node, IMethodSymbol helper) =>
        node.DescendantNodesAndSelf().OfType<IdentifierNameSyntax>().Any(id => model.GetSymbolInfo(id).Symbol is IParameterSymbol parameter && SymbolEqualityComparer.Default.Equals(parameter.ContainingSymbol, helper));

    /// <summary>The kind of argument that hands an assembly over (an Assembly, an assembly list, or marker types), else null.</summary>
    private static string? HandsAssembly(SemanticModel model, InvocationExpressionSyntax invocation, IMethodSymbol? method)
    {
        for (var i = 0; i < invocation.ArgumentList.Arguments.Count; i++)
        {
            var argument = invocation.ArgumentList.Arguments[i];
            var type = model.GetTypeInfo(argument.Expression).Type;
            if (type is null or { TypeKind: TypeKind.Error }) { if (argument.Expression is IdentifierNameSyntax id && (id.Identifier.Text.Contains("marker", StringComparison.OrdinalIgnoreCase) || id.Identifier.Text.Contains("assembl", StringComparison.OrdinalIgnoreCase))) return "markers"; continue; }
            var element = type is IArrayTypeSymbol array ? array.ElementType : type is INamedTypeSymbol { IsGenericType: true, TypeArguments: [var one] } ? one : type;
            if (element is { Name: "Assembly", ContainingNamespace.Name: "Reflection" }) return "assembly";
            var parameter = method is null || method.Parameters.Length == 0 ? null : method.Parameters[Math.Min(i, method.Parameters.Length - 1)];
            var named = parameter?.Name ?? argument.NameColon?.Name.Identifier.Text ?? argument.Expression.ToString();
            if (element is { Name: "Type", ContainingNamespace.Name: "System" } && (method is null || parameter is not null) && (named.Contains("marker", StringComparison.OrdinalIgnoreCase) || named.Contains("assembl", StringComparison.OrdinalIgnoreCase))) return "markers";
        }
        return null;
    }

    /// <summary>Adds the assemblies an expression names; a variable stands for the typeof markers of its member. Nothing readable adds nothing.</summary>
    private static void Read(SemanticModel model, ExpressionSyntax expression, HashSet<string> scope, int depth = 0)
    {
        var before = scope.Count;
        // A property, field or local holding the assembly: what it is set from.
        if (depth < 3 && expression is IdentifierNameSyntax or MemberAccessExpressionSyntax { Expression: ThisExpressionSyntax }
            && model.GetSymbolInfo(expression).Symbol is { DeclaringSyntaxReferences: [var reference], Kind: SymbolKind.Property or SymbolKind.Field or SymbolKind.Local })
        {
            var declared = reference.GetSyntax();
            var value = declared switch { PropertyDeclarationSyntax p => p.ExpressionBody?.Expression ?? p.Initializer?.Value, VariableDeclaratorSyntax v => v.Initializer?.Value, _ => null };
            if (value is not null) Read(model.Compilation.GetSemanticModel(declared.SyntaxTree), value, scope, depth + 1);
            if (scope.Count > before) return;
        }
        foreach (var node in expression.DescendantNodesAndSelf())
        {
            if (node is TypeOfExpressionSyntax typeOf && model.GetTypeInfo(typeOf.Type).Type?.ContainingAssembly is { } a) scope.Add(a.Name);
            else if (node is MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Assembly", Expression: var owner } && model.GetSymbolInfo(owner).Symbol is INamedTypeSymbol { ContainingAssembly: { } named }) scope.Add(named.Name);
            else if (node is InvocationExpressionSyntax inv && InvocationName(inv) is "GetExecutingAssembly" or "GetCallingAssembly") scope.Add(model.Compilation.AssemblyName ?? "");
        }
        if (scope.Count > before) return;
        var member = expression.AncestorsAndSelf().FirstOrDefault(n => n is MemberDeclarationSyntax);
        if (member is null) return;
        foreach (var typeOf in member.DescendantNodes().OfType<TypeOfExpressionSyntax>())
            if (model.GetTypeInfo(typeOf.Type).Type?.ContainingAssembly is { } a) scope.Add(a.Name);
    }
}
