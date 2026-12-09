using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// Microsoft.Extensions.DependencyInjection registrations: Add and TryAdd with a Scoped, Transient or Singleton lifetime in generic, typeof,
/// instance and factory forms, and typed HttpClients. Each links its implementation to its service. The implementation of an instance or
/// factory registration is the static type of the instance or of what the factory returns, when that is a concrete class; otherwise the
/// registration stays unresolved on its service. A constructor parameter of an implementation the container constructs whose type is a
/// registered service, in any project, is an injection. A call to a generic method of the repository whose body registers its own type
/// parameters (<c>Register&lt;TService, TImpl&gt;() =&gt; inner.AddScoped&lt;TService, TImpl&gt;()</c>), up to two such wrappers deep, registers the
/// call's type arguments with the inner call's lifetime, cited at the call (#1228).
/// </summary>
public sealed class DependencyInjection : IExtractor
{
    public string Id => "dependency_injection";

    private static readonly Dictionary<string, string> Lifetimes = new()
    {
        ["AddScoped"] = "Scoped", ["TryAddScoped"] = "Scoped",
        ["AddTransient"] = "Transient", ["TryAddTransient"] = "Transient",
        ["AddSingleton"] = "Singleton", ["TryAddSingleton"] = "Singleton",
        ["AddHttpClient"] = "Transient",
    };

    private ServiceRegistry? registry;

    public void Extract(ExtractionContext context)
    {
        // Every rule shares one registry, so it is held even when only an extension registers services.
        registry ??= context.Registry;
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var invocation in tree.GetRoot().DescendantNodes().OfType<InvocationExpressionSyntax>())
                if (Lifetimes.TryGetValue(InvocationName(invocation), out var lifetime))
                {
                    if (model.GetOperation(invocation) is not IInvocationOperation { TargetMethod: var method } operation || !InNamespace(method, "Microsoft.Extensions.DependencyInjection")) continue;
                    // A wrapper's own registration names its type parameters, so it registers nothing itself; its callers read it again.
                    foreach (var wrapper in method.TypeArguments.OfType<ITypeParameterSymbol>().Select(t => t.DeclaringMethod).OfType<IMethodSymbol>().Distinct<IMethodSymbol>(SymbolEqualityComparer.Default))
                        context.Trace?.Touch("fw+", Wrapper(wrapper));
                    Register(context, model, invocation, operation, lifetime);
                }
                // Only a call that writes its type arguments can hand a wrapper types it has no argument to infer them from; the rest are not bound.
                else if (GenericName(invocation) && model.GetSymbolInfo(invocation).Symbol is IMethodSymbol { IsGenericMethod: true } called && called.OriginalDefinition.DeclaringSyntaxReferences.Length > 0)
                {
                    var chain = new List<IMethodSymbol>();
                    var why = new List<string>();
                    var registrations = Wrapped(context, called, 2, chain, why).ToList();
                    // A facade whose body names a registration method but yields none is left unfollowed: a debug line names the step, and an unresolved row counts it (#1243).
                    // A registration still naming type parameters, from a call that fixes every one, did not substitute them.
                    if (registrations.Count > 0 && !called.TypeArguments.Any(t => t is ITypeParameterSymbol) && registrations.All(r => r.Types.Any(t => t is ITypeParameterSymbol))) why.Add("the facade's type parameters were not matched to the call's type arguments");
                    if (why.Count > 0 && registrations.All(r => r.Types.Any(t => t is ITypeParameterSymbol)))
                    {
                        var step = $"{called.OriginalDefinition.ToDisplayString()} at {context.PathOf(invocation.SyntaxTree)}: {why[0]}";
                        Notes.Enqueue(step);
                        if (model.GetEnclosingSymbol(invocation.SpanStart) is { } owner && context.LocalIdOf(owner) is { } ownerId)
                            context.Unresolved("registered_as", ownerId, invocation, "outside_capability", Rule("di_facade", step));
                    }
                    // A call site reads every wrapper its registrations went through, and a wrapper that hands its own type parameters on to one
                    // writes its own key from its file, so a warm process reads the call sites again when any of their bodies changes (#1206), and only then (#1252).
                    foreach (var m in chain) context.Trace?.Touch("fw?", Wrapper(m));
                    if (registrations.Any(r => r.Types.Any(t => t is ITypeParameterSymbol)))
                        foreach (var m in called.TypeArguments.OfType<ITypeParameterSymbol>().Select(t => t.DeclaringMethod).OfType<IMethodSymbol>().Distinct<IMethodSymbol>(SymbolEqualityComparer.Default))
                            context.Trace?.Touch("fw+", Wrapper(m));
                    var wrapper = called.ReducedFrom ?? called.OriginalDefinition;
                    foreach (var (name, inner, types) in registrations)
                    {
                        if (types.Any(t => t is ITypeParameterSymbol) || types.FirstOrDefault() is not { } service || context.LocalIdOf(service) is not { } serviceId) continue;
                        context.RegisterService(serviceId);
                        var implementation = types.Count > 1 ? types[1] : service;
                        if (implementation is not INamedTypeSymbol type || context.LocalIdOf(type) is not { } implementationId) continue;
                        context.RegisterService(serviceId, type);
                        var detail = Detail(name, inner);
                        detail["wrapper"] = $"{wrapper.ContainingType.ToDisplayString()}.{wrapper.Name}";
                        context.Relate("registered_as", implementationId, invocation, serviceId, detail);
                    }
                }
            // A ServiceDescriptor passed to Add, TryAdd, TryAddEnumerable or Replace registers like the Add* call it stands for (#1262).
            foreach (var node in tree.GetRoot().DescendantNodes().Where(n => n is InvocationExpressionSyntax or BaseObjectCreationExpressionSyntax))
                if (Descriptor(model, node) is { } d)
                {
                    foreach (var wrapper in d.Types.OfType<ITypeParameterSymbol>().Select(t => t.DeclaringMethod).OfType<IMethodSymbol>().Distinct<IMethodSymbol>(SymbolEqualityComparer.Default))
                        context.Trace?.Touch("fw+", Wrapper(wrapper));
                    if (d.Types[0] is not { } service || context.LocalIdOf(service) is not { } serviceId || d.Types[1] is not INamedTypeSymbol type || context.LocalIdOf(type) is not { } typeId) continue;
                    context.RegisterService(serviceId);
                    context.RegisterService(serviceId, type);
                    context.Relate("registered_as", typeId, node, serviceId, Detail(d.Name, d.Lifetime));
                }
            foreach (var declaration in tree.GetRoot().DescendantNodes().OfType<ClassDeclarationSyntax>())
                if (declaration.AttributeLists.Count > 0) RegisterExports(context, model, declaration);
        }
    }

    /// <summary>
    /// MEF: an Export-named attribute (Export, ExportLanguageService, ...) registers the class as the first typeof it names, and a bare
    /// [Export] as itself. Matched by name, since the MEF assembly is rarely referenced; the typeof binds either way.
    /// </summary>
    private static void RegisterExports(ExtractionContext context, SemanticModel model, ClassDeclarationSyntax declaration)
    {
        if (model.GetDeclaredSymbol(declaration) is not INamedTypeSymbol { IsAbstract: false } type || context.LocalIdOf(type) is not { } typeId) return;
        foreach (var attribute in declaration.AttributeLists.SelectMany(l => l.Attributes))
        {
            var name = attribute.Name is QualifiedNameSyntax q ? q.Right.Identifier.Text : attribute.Name is SimpleNameSyntax s ? s.Identifier.Text : "";
            if (name.EndsWith("Attribute", StringComparison.Ordinal)) name = name[..^9];
            if (!name.StartsWith("Export", StringComparison.Ordinal) || name.StartsWith("ExportMetadata", StringComparison.Ordinal)) continue;
            var arguments = attribute.ArgumentList?.Arguments ?? default;
            ITypeSymbol? service = arguments.Select(a => a.Expression).OfType<TypeOfExpressionSyntax>().Select(t => model.GetTypeInfo(t.Type).Type).FirstOrDefault()
                ?? (name == "Export" && arguments.Count == 0 ? type : null);
            if (service is null || context.LocalIdOf(service) is not { } serviceId) continue;
            context.RegisterService(serviceId, type);
            context.Relate("registered_as", typeId, attribute, serviceId, Rule("Export"));
        }
    }

    private void Register(ExtractionContext context, SemanticModel model, InvocationExpressionSyntax site, IInvocationOperation operation, string lifetime)
    {
        var method = operation.TargetMethod;
        var types = new List<ITypeSymbol?>(method.TypeArguments);
        ExpressionSyntax? supplied = null;
        foreach (var argument in operation.Arguments)
        {
            if (argument is not { ArgumentKind: ArgumentKind.Explicit, Parameter: { } parameter, Syntax: ArgumentSyntax { Expression: var expression } } || (method.IsExtensionMethod && parameter.Ordinal == 0)) continue;
            if (expression is TypeOfExpressionSyntax typeOf) types.Add(model.GetTypeInfo(typeOf.Type).Type);
            else if (IsType(parameter.Type, "System", "Type")) types.Add(null);
            // AddHttpClient's other arguments configure the client; they never supply it.
            else if (method.Name != "AddHttpClient") supplied ??= expression;
        }
        if (types.FirstOrDefault() is not { } service || context.LocalIdOf(service) is not { } serviceId) return;
        context.RegisterService(serviceId);
        var implementation = types.Count > 1 ? types[1] : supplied is null ? service : Supplied(model, supplied);
        if (implementation is null)
        {
            context.Unresolved("registered_as", serviceId, site, "outside_capability", Detail(method.Name, lifetime, "the instance or factory has no concrete class type"));
            return;
        }
        if (implementation is not INamedTypeSymbol type || context.LocalIdOf(type) is not { } implementationId) return;
        // The container calls only the constructors of the types it activates; an instance or factory builds its own.
        if (supplied is null) context.RegisterService(serviceId, type);
        context.Relate("registered_as", implementationId, site, serviceId, Detail(method.Name, lifetime));
    }

    /// <summary>
    /// The registrations a call to a repository method makes through its body, each with the inner method's name, its lifetime and its
    /// type arguments with the call's substituted for the wrapper's type parameters (a type parameter the call does not fix stays one).
    /// Follows wrappers of wrappers up to <paramref name="depth"/> methods deep, adding each wrapper it reads to <paramref name="chain"/>.
    /// </summary>
    // shortcut: only generic type arguments are followed (not typeof, instances or factories); follow those when a repository's facade takes them.
    private static IEnumerable<(string Name, string Lifetime, List<ITypeSymbol> Types)> Wrapped(ExtractionContext context, IMethodSymbol called, int depth, List<IMethodSymbol> chain, List<string> why)
    {
        if (depth == 0) yield break;
        // An extension method called on its receiver is the reduced form, whose type parameters are not those its body names.
        if (called.ReducedFrom is { } unreduced) called = unreduced.Construct([.. called.TypeArguments]);
        var definition = called.OriginalDefinition;
        chain.Add(definition);
        ITypeSymbol Substitute(ITypeSymbol t) => t is ITypeParameterSymbol p && SameMethod(p.DeclaringMethod, definition) ? called.TypeArguments[p.Ordinal] : t;
        foreach (var reference in definition.DeclaringSyntaxReferences)
        {
            var body = reference.GetSyntax();
            var names = body.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(i => GenericName(i) && Lifetimes.ContainsKey(InvocationName(i)));
            if (Compilation(context, body.SyntaxTree) is not { } compilation) { if (names) why.Add("no compilation holds the declaring tree"); continue; }
            var model = compilation == context.Compilation ? context.Model(body.SyntaxTree) : compilation.GetSemanticModel(body.SyntaxTree, ignoreAccessibility: true);
            foreach (var invocation in body.DescendantNodes().OfType<InvocationExpressionSyntax>().Where(GenericName))
            {
                if (model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol { IsGenericMethod: true } inner)
                {
                    if (Lifetimes.ContainsKey(InvocationName(invocation))) why.Add($"inner symbol of {InvocationName(invocation)} unresolved");
                    continue;
                }
                var types = inner.TypeArguments.Select(Substitute).ToList();
                if (Lifetimes.TryGetValue(inner.Name, out var lifetime) && InNamespace(inner, "Microsoft.Extensions.DependencyInjection")) yield return (inner.Name, lifetime, types);
                else if (Lifetimes.ContainsKey(inner.Name)) why.Add($"namespace or assembly mismatch for {inner.Name}: {inner.ContainingNamespace?.ToDisplayString()} in {inner.ContainingAssembly?.Name}");
                else if (inner.OriginalDefinition.DeclaringSyntaxReferences.Length > 0 && !SymbolEqualityComparer.Default.Equals(inner.OriginalDefinition, definition))
                    foreach (var r in Wrapped(context, inner.OriginalDefinition.Construct([.. types]), depth - 1, chain, why)) yield return r;
            }
            foreach (var node in body.DescendantNodes().Where(n => n is InvocationExpressionSyntax or BaseObjectCreationExpressionSyntax))
                if (Descriptor(model, node) is { } d) yield return (d.Name, d.Lifetime, d.Types.Select(t => Substitute(t!)).ToList());
        }
    }

    private static readonly HashSet<string> DescriptorSinks = ["Add", "TryAdd", "TryAddEnumerable", "Replace"];

    /// <summary>
    /// A ServiceDescriptor built with `ServiceDescriptor.Scoped/Singleton/Transient`, `Describe` or `new ServiceDescriptor` from a service and an
    /// implementation type (type arguments or typeof), and handed straight to Add, TryAdd, TryAddEnumerable or Replace: its name, lifetime and
    /// the two types (#1262). shortcut: a descriptor held in a variable, a list or built from a factory or instance is not followed, follow it when a repository does.
    /// </summary>
    private static (string Name, string Lifetime, List<ITypeSymbol?> Types)? Descriptor(SemanticModel model, SyntaxNode node)
    {
        if (node.Parent is not ArgumentSyntax { Parent: ArgumentListSyntax { Parent: InvocationExpressionSyntax sink } } || !DescriptorSinks.Contains(InvocationName(sink))) return null;
        if (model.GetSymbolInfo(node).Symbol is not IMethodSymbol method || method.ContainingType.Name != "ServiceDescriptor" || !InNamespace(method.ContainingType, "Microsoft.Extensions.DependencyInjection")) return null;
        var name = method.MethodKind == MethodKind.Constructor ? "new ServiceDescriptor" : method.Name;
        var types = new List<ITypeSymbol?>(method.TypeArguments);
        var lifetime = Lifetimes.GetValueOrDefault("Add" + name);
        var arguments = node switch { InvocationExpressionSyntax i => i.ArgumentList.Arguments, BaseObjectCreationExpressionSyntax o => o.ArgumentList?.Arguments ?? default, _ => default };
        foreach (var argument in arguments)
            if (argument.Expression is TypeOfExpressionSyntax typeOf) types.Add(model.GetTypeInfo(typeOf.Type).Type);
            else if (lifetime is null && argument.Expression.ToString().Split('.')[^1] is var l && l is "Singleton" or "Scoped" or "Transient") lifetime = l;
        return lifetime is not null && types.Count == 2 && types[0] is not null && types[1] is not null ? (name, lifetime, types) : null;
    }

    /// <summary>The compilation that holds a tree: the project's own, or one it references.</summary>
    internal static Compilation? Compilation(ExtractionContext context, SyntaxTree tree) =>
        context.Compilation.ContainsSyntaxTree(tree) ? context.Compilation
        : context.Compilation.References.OfType<CompilationReference>().Select(r => r.Compilation).FirstOrDefault(c => c.ContainsSyntaxTree(tree));

    private static bool GenericName(InvocationExpressionSyntax invocation) =>
        invocation.Expression is GenericNameSyntax or MemberAccessExpressionSyntax { Name: GenericNameSyntax } or MemberBindingExpressionSyntax { Name: GenericNameSyntax };

    /// <summary>The steps unfollowed facade calls failed at, for the debug log (#1243); the host drains it after an analysis.</summary>
    internal static readonly System.Collections.Concurrent.ConcurrentQueue<string> Notes = new();

    // The same method seen through two compilations of its project (a facade project reached through other project references) is two symbols that compare unequal, so its type parameters never matched and no registration got the call's types (#1243).
    private static bool SameMethod(IMethodSymbol? a, IMethodSymbol b) => SymbolEqualityComparer.Default.Equals(a, b) || a is not null && a.ToDisplayString() == b.ToDisplayString();

    private static string Wrapper(IMethodSymbol method) => $"fw#di_wrapper#{method.OriginalDefinition.ToDisplayString()}";

    public void Finish()
    {
        if (registry is null) return;
        foreach (var (id, (context, type)) in registry.Constructed)
        {
            // What an entry reads and relates is the registration's, for a warm process's scoped stage (#1196).
            registry.Trace?.Enter(id);
            // A MEF class's imports are the parameters of its [ImportingConstructor] constructor alone.
            foreach (var constructor in Importing(type) ?? type.InstanceConstructors.Where(c => !c.IsImplicitlyDeclared))
                foreach (var parameter in constructor.Parameters)
                    if (context.LocalIdOf(parameter.Type) is { } service && registry.Services.Contains(service) && parameter.DeclaringSyntaxReferences is [var syntax, ..])
                        context.Relate("injects", id, syntax.GetSyntax(), service, Rule("constructor"));
        }
    }

    private static IEnumerable<IMethodSymbol>? Importing(INamedTypeSymbol type)
    {
        var marked = type.InstanceConstructors.Where(c => c.DeclaringSyntaxReferences.Any(r => r.GetSyntax() is ConstructorDeclarationSyntax d
            && d.AttributeLists.SelectMany(l => l.Attributes).Any(a => a.Name.ToString().Contains("ImportingConstructor")))).ToList();
        return marked.Count > 0 ? marked : null;
    }

    /// <summary>The concrete class an instance argument has, or that every return of a factory lambda has; else null.</summary>
    private static INamedTypeSymbol? Supplied(SemanticModel model, ExpressionSyntax expression)
    {
        List<ExpressionSyntax?> results = expression switch
        {
            AnonymousFunctionExpressionSyntax { ExpressionBody: { } body } => [body],
            AnonymousFunctionExpressionSyntax { Block: { } block } => block.DescendantNodes(n => n is not (AnonymousFunctionExpressionSyntax or LocalFunctionStatementSyntax))
                .OfType<ReturnStatementSyntax>().Select(r => r.Expression).ToList(),
            _ => [expression],
        };
        var types = results.Select(r => r is null ? null : model.GetTypeInfo(r).Type).Distinct(SymbolEqualityComparer.Default).ToList();
        return types is [INamedTypeSymbol { TypeKind: TypeKind.Class, IsAbstract: false } type] ? type : null;
    }

    private static Dictionary<string, string> Detail(string rule, string lifetime, string? why = null)
    {
        var detail = Rule(rule, why);
        detail["lifetime"] = lifetime;
        return detail;
    }
}
