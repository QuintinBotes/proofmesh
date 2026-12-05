using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// Registration by scanning an assembly (#1128): <c>assembly.GetTypes()</c> and its relatives, a Scrutor <c>FromAssemblyOf</c> scan, and a call that hands an assembly
/// (or marker types, or an assembly list) to a library or a helper that scans it. No call or reference names the classes such a scan finds, so each site is an unresolved
/// <c>registered_as</c> on its owner, with the assemblies it scans when they can be read: <c>typeof(X).Assembly</c>, <c>Assembly.GetAssembly(typeof(X))</c>, a static
/// <c>X.Assembly</c>, the executing assembly, and for a variable the <c>typeof</c> markers in the same member. A scan whose assembly cannot be read has an empty list.
/// The filter of a scan (a base type, an interface, a name suffix) is not read: every class of a scanned assembly stays possible.
/// </summary>
public sealed class AssemblyScans : IExtractor
{
    public string Id => "assembly_scans";

    private static readonly HashSet<string> ReflectionMethods = ["GetTypes", "GetExportedTypes"], ReflectionProperties = ["DefinedTypes", "ExportedTypes"];
    private static readonly HashSet<string> ScrutorMethods = ["FromAssemblyOf", "FromAssemblies", "FromAssemblyDependencies", "FromCallingAssembly", "FromEntryAssembly", "FromApplicationDependencies", "FromDependencyContext"];

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                ExpressionSyntax? receiver = null;
                var scope = new HashSet<string>(StringComparer.Ordinal);
                var what = "";
                switch (node)
                {
                    case InvocationExpressionSyntax invocation:
                        var method = model.GetSymbolInfo(invocation).Symbol as IMethodSymbol;
                        var name = InvocationName(invocation);
                        if (ReflectionMethods.Contains(name) && method?.ContainingType is { Name: "Assembly", ContainingNamespace.Name: "Reflection" } && invocation.Expression is MemberAccessExpressionSyntax access)
                        {
                            receiver = access.Expression;
                            what = $"{name}()";
                        }
                        else if (ScrutorMethods.Contains(name) && (method is null || method.ContainingNamespace?.ToDisplayString().StartsWith("Scrutor", StringComparison.Ordinal) == true))
                        {
                            what = $"Scrutor {name}";
                            if (method is { TypeArguments: [var marker] } && marker.ContainingAssembly is { } fromMarker) scope.Add(fromMarker.Name);
                            else if (name == "FromCallingAssembly") scope.Add(context.Project.Name);
                            else foreach (var a in invocation.ArgumentList.Arguments) Read(model, a.Expression, scope);
                        }
                        else if (name != "GetAssembly" && (method is null || (method.ContainingNamespace?.ToDisplayString() is { } ns && ns != "System" && !ns.StartsWith("System.", StringComparison.Ordinal))) && HandsAssembly(model, invocation, method) is { } handed)
                        {
                            what = $"{name}({handed})";
                            foreach (var a in invocation.ArgumentList.Arguments) Read(model, a.Expression, scope);
                        }
                        else continue;
                        break;
                    case MemberAccessExpressionSyntax { Name.Identifier.ValueText: var property } propertyAccess when ReflectionProperties.Contains(property)
                        && model.GetSymbolInfo(propertyAccess).Symbol is IPropertySymbol { ContainingType: { Name: "Assembly", ContainingNamespace.Name: "Reflection" } }:
                        receiver = propertyAccess.Expression;
                        what = property;
                        break;
                    default: continue;
                }
                if (receiver is not null) Read(model, receiver, scope);
                context.Unresolved("registered_as", context.OwnerOf(node)!, node, "outside_capability", new Dictionary<string, string>
                {
                    ["rule"] = "assembly_scan",
                    ["why"] = "classes found by scanning an assembly are registered at run time, so no call or reference names them; the scan's filter is not read",
                    ["scan"] = what,
                    ["assemblies"] = string.Join(";", scope.Order(StringComparer.Ordinal)),
                });
            }
        }
    }

    /// <summary>The kind of argument that hands an assembly over (an Assembly, an assembly list, or marker types), else null.</summary>
    private static string? HandsAssembly(SemanticModel model, InvocationExpressionSyntax invocation, IMethodSymbol? method)
    {
        for (var i = 0; i < invocation.ArgumentList.Arguments.Count; i++)
        {
            var type = model.GetTypeInfo(invocation.ArgumentList.Arguments[i].Expression).Type;
            if (type is null or { TypeKind: TypeKind.Error }) { if (invocation.ArgumentList.Arguments[i].Expression is IdentifierNameSyntax id && (id.Identifier.Text.Contains("marker", StringComparison.OrdinalIgnoreCase) || id.Identifier.Text.Contains("assembl", StringComparison.OrdinalIgnoreCase))) return "markers"; continue; }
            var element = type is IArrayTypeSymbol array ? array.ElementType : type is INamedTypeSymbol { IsGenericType: true, TypeArguments: [var one] } ? one : type;
            if (element is { Name: "Assembly", ContainingNamespace.Name: "Reflection" }) return "assembly";
            var argument = invocation.ArgumentList.Arguments[i];
            var parameter = method is null || method.Parameters.Length == 0 ? null : method.Parameters[Math.Min(i, method.Parameters.Length - 1)];
            var named = parameter?.Name ?? argument.NameColon?.Name.Identifier.Text ?? argument.Expression.ToString();
            if (element is { Name: "Type", ContainingNamespace.Name: "System" } && (method is null || parameter is not null) && (named.Contains("marker", StringComparison.OrdinalIgnoreCase) || named.Contains("assembl", StringComparison.OrdinalIgnoreCase))) return "markers";
        }
        return null;
    }

    /// <summary>Adds the assemblies an expression names; a variable stands for the typeof markers of its member. Nothing readable adds nothing.</summary>
    private static void Read(SemanticModel model, ExpressionSyntax expression, HashSet<string> scope)
    {
        var before = scope.Count;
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
