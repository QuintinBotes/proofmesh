using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Proofmesh.Adapter.CSharp;

/// <summary>Calls, inheritance, overrides, and project structure, resolved with the semantic model.</summary>
public static class Extractor
{
    public sealed record FileFacts(List<FactRelationship> Relationships, int Unresolved);

    public static FileFacts Relationships(SemanticModel model, SyntaxTree tree, DeclarationIndex index, bool dependenciesMissing, IReadOnlyList<string>? missingPackages = null)
    {
        // An unbound name is blamed on a missing package only when this project actually lacks one, and the blame names every one of
        // them, so a count per package covers all of them.
        var unbound = dependenciesMissing ? "dependency_missing" : "unknown_name";
        var blame = dependenciesMissing && missingPackages is { Count: > 0 }
            ? new Dictionary<string, string> { ["packages"] = string.Join(", ", missingPackages) }
            : null;
        var path = index.PathOf(tree)!;
        var rels = new List<FactRelationship>();
        var references = new Dictionary<(string Owner, string Target), (FactSite Site, SortedSet<string> Uses, List<FactRange> More, FactRef? External, SortedSet<string> Closed)>();
        var unresolved = 0;
        var root = tree.GetRoot();
        foreach (var node in root.DescendantNodes())
        {
            switch (node)
            {
                // nameof is an operator the compiler folds to a string, not a call; the names inside it are references.
                case InvocationExpressionSyntax { Expression: IdentifierNameSyntax { Identifier.ValueText: "nameof" } } when model.GetOperation(node) is Microsoft.CodeAnalysis.Operations.INameOfOperation:
                    break;
                case InvocationExpressionSyntax or BaseObjectCreationExpressionSyntax:
                {
                    var owner = index.OwnerOf(node) ?? index.ModuleOf(path);
                    if (owner is null) continue;
                    var r = ResolveCall(model, (ExpressionSyntax)node, index, unbound);
                    if (r.Resolution == "resolved" && r.Target?.Symbol == owner) continue;
                    if (r.Resolution is not ("resolved" or "resolved_external")) unresolved++;
                    var detail = r.Resolution is "resolved" or "resolved_external" ? r.Detail : Unbound(model, (ExpressionSyntax)node, r.Reason == "dependency_missing" ? blame : r.Detail);
                    // A call that fails only because a name inside it does not bind is blamed on that name, not on the analysis.
                    var reason = r.Reason == "outside_capability" && detail is not null && detail.TryGetValue("compiler", out var compiler) && UnboundNameErrors.Any(compiler.StartsWith) ? unbound : r.Reason;
                    if (reason != r.Reason && reason == "dependency_missing" && blame is not null) foreach (var (k, v) in blame) detail![k] = v;
                    rels.Add(new FactRelationship("calls", "semantic_resolver", FactRef.Sym(owner), new FactSite(path, index.RangeOf(tree, CallSpan(tree, node))), r.Resolution, r.Target, reason, r.Candidates, Detail: detail));
                    break;
                }
                case SimpleNameSyntax name when References.Of(model, name, index) is { } reference:
                {
                    var owner = index.OwnerOf(name) ?? index.ModuleOf(path);
                    if (owner is null || owner == reference.Target) break;
                    var at = index.RangeOf(tree, reference.Site.Span);
                    // One reference stands for every site of the user, so it names the constructed types of all of them, or none when one is not known ("").
                    var closed = DispatchedThrough(model, name, reference.Symbol) ?? "";
                    if (references.TryGetValue((owner, reference.Target), out var seen)) { seen.Uses.Add(reference.Use); seen.More.Add(at); seen.Closed.Add(closed); }
                    else references[(owner, reference.Target)] = (new FactSite(path, at), new SortedSet<string>(StringComparer.Ordinal) { reference.Use }, [], reference.External, new SortedSet<string>(StringComparer.Ordinal) { closed });
                    break;
                }
                case BaseTypeDeclarationSyntax { BaseList: { } baseList } type when model.GetDeclaredSymbol(type) is INamedTypeSymbol declared && index.LocalIdOf(declared) is { } source:
                {
                    rels.AddRange(InheritedImplementations(type, declared, path, index));
                    foreach (var bt in baseList.Types)
                    {
                        var t = model.GetTypeInfo(bt.Type).Type as INamedTypeSymbol;
                        var kind = t?.TypeKind == TypeKind.Interface || declared.TypeKind == TypeKind.Interface ? "implements" : "inherits";
                        var site = new FactSite(path, index.RangeOf(tree, bt.Span));
                        // A base type that does not bind keeps the name it is written with, which the gRPC server rule reads (FR403).
                        if (t is null || t.TypeKind == TypeKind.Error)
                        {
                            unresolved++;
                            var detail = new Dictionary<string, string> { ["name"] = bt.Type.ToString() };
                            if (unbound == "dependency_missing" && blame is not null) foreach (var (k, v) in blame) detail[k] = v;
                            rels.Add(new FactRelationship(kind, "semantic_resolver", FactRef.Sym(source), site, "unresolved", Reason: unbound, Detail: detail));
                            continue;
                        }
                        rels.Add(Link(kind, source, site, t, index, kind == "implements" ? [Declared(t)] : []));
                    }
                    break;
                }
                case MethodDeclarationSyntax or PropertyDeclarationSyntax when model.GetDeclaredSymbol(node) is { ContainingType.TypeKind: not TypeKind.Interface } declared && index.LocalIdOf(declared) is { } source:
                {
                    var member = (MemberDeclarationSyntax)node;
                    var overridden = (declared as IMethodSymbol)?.OverriddenMethod ?? (ISymbol?)(declared as IPropertySymbol)?.OverriddenProperty;
                    if (overridden is not null && member.Modifiers.Any(SyntaxKind.OverrideKeyword))
                        rels.Add(Link("overrides", source, new FactSite(path, index.RangeOf(tree, member.Modifiers.First(x => x.IsKind(SyntaxKind.OverrideKeyword)).Span)), overridden, index, [Declared(overridden.ContainingType)]));
                    // Callers that go through an interface reach the implementation by dispatch, so the member records what it implements.
                    // shortcut: an implementation inherited from a base class that does not itself implement the interface is not linked.
                    var name = node is MethodDeclarationSyntax md ? md.Identifier : ((PropertyDeclarationSyntax)node).Identifier;
                    // One member may implement the same open member for several constructed types: one fact, naming all of them.
                    foreach (var contracts in Implemented(declared).GroupBy(c => c.OriginalDefinition, SymbolEqualityComparer.Default))
                        rels.Add(Link("implements", source, new FactSite(path, index.RangeOf(tree, name.Span)), contracts.First(), index, contracts.Select(c => Declared(c.ContainingType))));
                    break;
                }
            }
        }
        // One reference per user and target, cited at its first site, with every way the user touches the target and every further site (protocol 1.3).
        foreach (var ((owner, target), (site, uses, more, external, closed)) in references)
        {
            var detail = new Dictionary<string, string> { ["use"] = string.Join(",", uses) };
            if (!closed.Contains("")) detail["closed"] = string.Join('|', closed);
            rels.Add(new FactRelationship("references", "semantic_resolver", FactRef.Sym(owner), site, external is null ? "resolved" : "resolved_external", external ?? FactRef.Sym(target), Detail: detail, Sites: more.Count > 0 ? more : null));
        }
        if (index.RazorOf(tree) is { } razor) unresolved += RazorFacts(model, tree, index, razor, unbound, rels);
        // C# has no per-type import: a `using` names a namespace, and a type in the same namespace needs none. A file that uses a type or
        // member declared in another file imports that file, in the same namespace or not, cited at its first use.
        var imported = new HashSet<string>();
        foreach (var r in rels.ToList())
            if (r.Resolution == "resolved" && r.Detail?.ContainsKey("inferred") != true && r.Type is "calls" or "references" or "inherits" or "implements" or "overrides" or "renders" or "injects" && r.Target?.Symbol is { } t
                && index.PathOfId(t) is { } to && to != path && imported.Add(to))
                rels.Add(new FactRelationship("imports", "semantic_resolver", FactRef.OfFile(path), r.Site, "resolved", FactRef.OfFile(to)));
        foreach (var (directive, to) in UsingImports(model, index))
            if (to != path && imported.Add(to))
                rels.Add(new FactRelationship("imports", "semantic_resolver", FactRef.OfFile(path), new FactSite(path, index.RangeOf(tree, directive.Span)), "resolved", FactRef.OfFile(to)));
        // A file carries a member's declarations once, at its first use: the facts of every file stand alone in the cache, and a repeat only grows the answer.
        var carried = new HashSet<(string, string)>();
        FactRef? Once(FactRef? r) => r?.External is { Declarations: not null } e && !carried.Add((e.Module, e.Name)) ? r with { External = e with { Declarations = null, DeclarationCount = null } } : r;
        for (var i = 0; i < rels.Count; i++) rels[i] = rels[i] with { Source = Once(rels[i].Source)!, Target = Once(rels[i].Target) };
        return new FileFacts(rels, unresolved);
    }

    /// <summary>
    /// What a .razor file says beyond its C# (#881): a capitalised tag renders the component of that name, as it binds from inside the file's class (so its
    /// `@using` lines count), and an `@inject` injects the type it names. A component or type of the repository is a resolved fact; one that binds nowhere
    /// is unresolved, since the file may render something the analysis could not load; one from a framework or package is not recorded. Returns the unresolved count.
    /// </summary>
    private static int RazorFacts(SemanticModel model, SyntaxTree tree, DeclarationIndex index, RazorTree razor, string unbound, List<FactRelationship> rels)
    {
        var path = index.PathOf(tree)!;
        var unresolved = 0;
        var root = tree.GetRoot();
        var owner = root.DescendantNodes().OfType<ClassDeclarationSyntax>().FirstOrDefault() is { } declaration && model.GetDeclaredSymbol(declaration) is { } symbol ? index.LocalIdOf(symbol) : null;
        if (owner is null) return 0;
        foreach (var tag in razor.Tags)
        {
            var site = new FactSite(path, index.RazorRange(tree, tag.Start, tag.End));
            var found = tag.Name.Contains('.')
                ? model.GetSpeculativeSymbolInfo(razor.ClassBody, SyntaxFactory.ParseTypeName(tag.Name), SpeculativeBindingOption.BindAsTypeOrNamespace).Symbol as INamedTypeSymbol
                : model.LookupNamespacesAndTypes(razor.ClassBody, null, tag.Name).OfType<INamedTypeSymbol>().FirstOrDefault();
            if (found is null)
            {
                unresolved++;
                rels.Add(new FactRelationship("renders", "framework_adapter", FactRef.Sym(owner), site, "unresolved", Reason: unbound, Detail: new Dictionary<string, string> { ["rule"] = "razor_component", ["name"] = tag.Name }));
            }
            else if (index.LocalIdOf(found) is { } target && target != owner)
                rels.Add(new FactRelationship("renders", "framework_adapter", FactRef.Sym(owner), site, "resolved", FactRef.Sym(target), Detail: new Dictionary<string, string> { ["rule"] = "razor_component" }));
        }
        // What the reading could not follow stays a boundary at the construct, so the file's partial syntax says where and why (#881).
        foreach (var (why, at) in razor.Gaps)
            rels.Add(new FactRelationship("references", "framework_adapter", FactRef.Sym(owner), new FactSite(path, index.RazorRange(tree, at, at + 1)), "unresolved", Reason: "outside_capability", Detail: new Dictionary<string, string> { ["rule"] = "razor_gap", ["why"] = why }));
        foreach (var (start, length) in razor.Injects)
        {
            if (root.FindNode(new Microsoft.CodeAnalysis.Text.TextSpan(start, length)).AncestorsAndSelf().OfType<PropertyDeclarationSyntax>().FirstOrDefault() is not { } property) continue;
            var site = new FactSite(path, index.RangeOf(tree, property.Type.Span));
            var type = model.GetTypeInfo(property.Type).Type;
            if (type is null or { TypeKind: TypeKind.Error })
            {
                unresolved++;
                rels.Add(new FactRelationship("injects", "framework_adapter", FactRef.Sym(owner), site, "unresolved", Reason: unbound, Detail: new Dictionary<string, string> { ["rule"] = "razor_inject", ["name"] = property.Type.ToString() }));
            }
            else if (index.LocalIdOf(type) is { } target && target != owner)
                rels.Add(new FactRelationship("injects", "framework_adapter", FactRef.Sym(owner), site, "resolved", FactRef.Sym(target), Detail: new Dictionary<string, string> { ["rule"] = "razor_inject" }));
        }
        return unresolved;
    }

    /// <summary>A `using` names a namespace, and every file declaring a type in it (or in a namespace named earlier in the dotted name) is imported, in this order.</summary>
    internal static IEnumerable<(UsingDirectiveSyntax Directive, string Path)> UsingImports(SemanticModel model, DeclarationIndex index) =>
        from directive in model.SyntaxTree.GetRoot().DescendantNodes().OfType<UsingDirectiveSyntax>()
        where directive.Alias is null && directive.StaticKeyword.IsKind(SyntaxKind.None) && directive.Name is not null && !index.IsInherited(model.SyntaxTree, directive.Span)
        from part in directive.Name!.DescendantNodesAndSelf().OfType<NameSyntax>()
        let ns = model.GetSymbolInfo(part).Symbol as INamespaceSymbol
        where ns is not null
        from to in index.NamespacePaths(model.Compilation, ns)
        select (directive, to);

    /// <summary>A call whose name is on a later line than the start of its receiver chain (`xs` then `.Flat()` on the next line) is cited from its own name, not from the chain's first line (#710).</summary>
    private static Microsoft.CodeAnalysis.Text.TextSpan CallSpan(SyntaxTree tree, SyntaxNode node)
    {
        SimpleNameSyntax? name = node is InvocationExpressionSyntax { Expression: var callee } ? callee switch { MemberAccessExpressionSyntax a => a.Name, MemberBindingExpressionSyntax b => b.Name, _ => null } : null;
        return name is not null && tree.GetLineSpan(name.Span).StartLinePosition.Line != tree.GetLineSpan(node.Span).StartLinePosition.Line
            ? Microsoft.CodeAnalysis.Text.TextSpan.FromBounds(name.SpanStart, node.Span.End)
            : node.Span;
    }

    /// <summary>
    /// What a call that does not bind still tells: the name it calls and its argument count, which find its likely targets by name,
    /// and the compiler's first error inside it, which says what to check by hand.
    /// </summary>
    /// <summary>Compiler errors that mean a name does not bind: an unknown type, name or namespace member, or a type in an assembly the analysis lacks.</summary>
    private static readonly string[] UnboundNameErrors = ["CS0246:", "CS0103:", "CS0234:", "CS0012:"];

    private static Dictionary<string, string> Unbound(SemanticModel model, ExpressionSyntax node, IReadOnlyDictionary<string, string>? known)
    {
        var detail = known is null ? new Dictionary<string, string>() : new Dictionary<string, string>(known);
        var callee = node switch
        {
            InvocationExpressionSyntax invocation => Frameworks.InvocationName(invocation),
            ObjectCreationExpressionSyntax { Type: var type } => type switch { SimpleNameSyntax s => s.Identifier.ValueText, QualifiedNameSyntax q => q.Right.Identifier.ValueText, _ => "" },
            _ => "",
        };
        if (callee.Length > 0) detail["callee"] = callee;
        var arguments = node switch { InvocationExpressionSyntax i => i.ArgumentList.Arguments.Count, BaseObjectCreationExpressionSyntax o => o.ArgumentList?.Arguments.Count ?? 0, _ => 0 };
        detail["arity"] = arguments.ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (model.GetDiagnostics(node.Span).FirstOrDefault(d => d.Severity == DiagnosticSeverity.Error) is { } error)
        {
            var message = error.GetMessage(System.Globalization.CultureInfo.InvariantCulture);
            detail["compiler"] = $"{error.Id}: {(message.Length > 200 ? message[..200] + "…" : message)}";
        }
        return detail;
    }

    private static IEnumerable<ISymbol> Implemented(ISymbol member)
    {
        var explicitly = member switch { IMethodSymbol m => m.ExplicitInterfaceImplementations.CastArray<ISymbol>(), IPropertySymbol p => p.ExplicitInterfaceImplementations.CastArray<ISymbol>(), _ => [] };
        if (!explicitly.IsEmpty) return explicitly;
        var type = member.ContainingType;
        return type.AllInterfaces.SelectMany(i => i.GetMembers(member.Name)).Where(c => SymbolEqualityComparer.Default.Equals(type.FindImplementationForInterfaceMember(c), member));
    }

    /// <summary>
    /// The members a base class declares that also implement an interface this type adds for other type arguments (`class CityRepo : IRepo&lt;City&gt;`
    /// with `Clear()`, then `class Both : CityRepo, IRepo&lt;Bill&gt;`): a call through IRepo&lt;Bill&gt; runs CityRepo.Clear, which its own declaration cannot say.
    /// </summary>
    private static IEnumerable<FactRelationship> InheritedImplementations(BaseTypeDeclarationSyntax type, INamedTypeSymbol declared, string path, DeclarationIndex index)
    {
        if (declared.TypeKind != TypeKind.Class || declared.BaseType is not { SpecialType: not SpecialType.System_Object } parent) yield break;
        var site = new FactSite(path, index.RangeOf(type.SyntaxTree, type.Identifier.Span));
        var added = declared.AllInterfaces.Where(i => i.IsGenericType && !parent.AllInterfaces.Contains(i, SymbolEqualityComparer.Default) && parent.AllInterfaces.Any(p => SymbolEqualityComparer.Default.Equals(p.OriginalDefinition, i.OriginalDefinition)));
        foreach (var group in added.SelectMany(i => i.GetMembers()).Select(c => (Contract: c, Member: declared.FindImplementationForInterfaceMember(c)))
            .Where(x => x.Member is IMethodSymbol or IPropertySymbol && !SymbolEqualityComparer.Default.Equals(x.Member.ContainingType, declared) && x.Member.ContainingType.TypeKind == TypeKind.Class)
            .GroupBy(x => (Member: index.LocalIdOf(x.Member!), Contract: index.LocalIdOf(x.Contract))))
            if (group.Key is { Member: { } member, Contract: not null })
                yield return Link("implements", member, site, group.First().Contract, index, group.Select(x => Declared(x.Contract.ContainingType)));
    }

    /// <summary>
    /// The constructed type a member is declared in, when every type argument is known and fixed: null for a type that is not generic, has an open
    /// argument, is variant (an IReader&lt;out T&gt; receiver may hold another construction) or has an argument that is written in more than one way.
    /// shortcut: a file linked into several projects is read in its first project only, so a type argument that names another type in another project is not seen.
    /// </summary>
    private static string? Closed(INamedTypeSymbol? type) =>
        type is null || SymbolEqualityComparer.Default.Equals(type, type.OriginalDefinition) || !IsClosed(type) || type.TypeParameters.Any(p => p.Variance != VarianceKind.None)
            ? null
            : type.ToDisplayString(ClosedFormat);

    /// <summary>
    /// What an edge declared in code says about the constructed types it serves: the constructed type when it is closed, else (a subclass `BillRepo&lt;TBill&gt; : Repo&lt;TBill&gt; where TBill : Bill`)
    /// the constraint of the first type argument that is a type parameter with a fixed constraint, as `Repo&lt;T&gt;#0:Bill`, the constructed types whose argument derives from Bill (#793).
    /// shortcut: one constraint is named, the others are not, so the edge meets more than it needs to, never fewer.
    /// </summary>
    private static string? Declared(INamedTypeSymbol? type)
    {
        if (Closed(type) is { } closed) return closed;
        if (type is null || SymbolEqualityComparer.Default.Equals(type, type.OriginalDefinition) || type.TypeParameters.Any(p => p.Variance != VarianceKind.None)) return null;
        for (var i = 0; i < type.TypeArguments.Length; i++)
            if (type.TypeArguments[i] is ITypeParameterSymbol p && p.ConstraintTypes.FirstOrDefault(IsClosed) is { } bound)
                return $"{Template(type)}#{i}:{bound.ToDisplayString(ClosedFormat)}";
        return null;
    }

    private static string Template(INamedTypeSymbol type) => type.OriginalDefinition.ToDisplayString(ClosedFormat);

    /// <summary>The names a use through a constructed type shares with a declaration constrained to a type: the argument's own type and every type it derives from or implements, as `Declared` writes them.</summary>
    private static IEnumerable<string> Constrained(INamedTypeSymbol type)
    {
        for (var i = 0; i < type.TypeArguments.Length; i++)
        {
            var arg = type.TypeArguments[i];
            for (var t = arg; t is { SpecialType: not (SpecialType.System_Object or SpecialType.System_ValueType) }; t = t.BaseType)
                yield return $"{Template(type)}#{i}:{t.ToDisplayString(ClosedFormat)}";
            foreach (var t in arg.AllInterfaces) yield return $"{Template(type)}#{i}:{t.ToDisplayString(ClosedFormat)}";
        }
    }

    private static readonly SymbolDisplayFormat ClosedFormat = SymbolDisplayFormat.FullyQualifiedFormat.WithGlobalNamespaceStyle(SymbolDisplayGlobalNamespaceStyle.Omitted);

    // A tuple's names, dynamic and nint are spellings of the same runtime type, so they are not compared.
    private static bool IsClosed(ITypeSymbol type) => type switch
    {
        IArrayTypeSymbol a => IsClosed(a.ElementType),
        INamedTypeSymbol { TypeKind: not TypeKind.Error, IsTupleType: false, SpecialType: not (SpecialType.System_IntPtr or SpecialType.System_UIntPtr) } n => n.TypeArguments.All(IsClosed) && (n.ContainingType is null || IsClosed(n.ContainingType)),
        _ => false,
    };

    /// <summary>The constructed type a use of a member that dispatches goes through, for code that is not itself generic; null when it is not known.</summary>
    private static string? DispatchedThrough(SemanticModel model, SyntaxNode node, ISymbol? member)
    {
        if (member is not (IMethodSymbol or IPropertySymbol) || !(member.IsAbstract || member.IsVirtual || member.IsOverride) || Closed(member.ContainingType) is not { } closed) return null;
        for (var s = model.GetEnclosingSymbol(node.SpanStart); s is not null; s = s.ContainingSymbol)
            if (s is IMethodSymbol { IsGenericMethod: true } or INamedTypeSymbol { IsGenericType: true }) return null;
        return string.Join('|', Constrained(member.ContainingType).Prepend(closed));
    }

    private static FactRelationship Link(string type, string source, FactSite site, ISymbol target, DeclarationIndex index, IEnumerable<string?> closed) =>
        index.LocalIdOf(target) is { } local
            ? new FactRelationship(type, "semantic_resolver", FactRef.Sym(source), site, "resolved", FactRef.Sym(local), Detail: ClosedDetail(closed))
            : new FactRelationship(type, "semantic_resolver", FactRef.Sym(source), site, "resolved_external", External(target));

    private static Dictionary<string, string>? ClosedDetail(IEnumerable<string?> closed)
    {
        var all = closed.Distinct().Order(StringComparer.Ordinal).ToList();
        return all.Count == 0 || all.Contains(null) ? null : new Dictionary<string, string> { ["closed"] = string.Join('|', all) };
    }

    /// <summary>`base.X()` is compiled as a non-virtual call to the base implementation, so it never dispatches to an override: the call says so (#804). A call on `this` or a sealed or non-virtual member has no override to reach.</summary>
    private static Dictionary<string, string>? NonVirtualDetail(ExpressionSyntax node, ISymbol member, Dictionary<string, string>? detail) =>
        node is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Expression: BaseExpressionSyntax } } && member is IMethodSymbol && (member.IsAbstract || member.IsVirtual || member.IsOverride)
            ? new Dictionary<string, string>(detail ?? []) { ["non_virtual"] = "true" }
            : detail;

    /// <summary>A call of an instance method on `this`, written `X()`, `this.X()` or `base.X()`, runs on the caller's own object, so a member it reaches by dispatch is an override of that object's type (#869). A call on another object whose type is a class derived from the one that declares the member says that type (`receiver_type`, its qualified name, #875).</summary>
    private static Dictionary<string, string>? ThisDetail(SemanticModel model, ExpressionSyntax node, ISymbol member, DeclarationIndex index, Dictionary<string, string>? detail)
    {
        if (node is not InvocationExpressionSyntax { Expression: var callee } || member is not IMethodSymbol { IsStatic: false, MethodKind: MethodKind.Ordinary }) return detail;
        if (callee is IdentifierNameSyntax or GenericNameSyntax or MemberAccessExpressionSyntax { Expression: ThisExpressionSyntax or BaseExpressionSyntax }) return new Dictionary<string, string>(detail ?? []) { ["receiver"] = "this" };
        return callee is MemberAccessExpressionSyntax { Expression: var receiver } && model.GetTypeInfo(receiver).Type is INamedTypeSymbol { TypeKind: TypeKind.Class or TypeKind.Struct, IsGenericType: false } type && !SymbolEqualityComparer.Default.Equals(type, member.ContainingType) && index.LocalIdOf(type) is not null
            ? new Dictionary<string, string>(detail ?? []) { ["receiver_type"] = DeclarationIndex.Qualified(type) }
            : detail;
    }

    private sealed record Resolved(string Resolution, FactRef? Target = null, string? Reason = null, IReadOnlyList<string>? Candidates = null, Dictionary<string, string>? Detail = null);

    internal static FactRef External(ISymbol s)
    {
        var module = s.ContainingAssembly?.Name ?? (s.Locations.Any(l => l.IsInSource) ? "generated" : "unknown");
        var name = s is INamedTypeSymbol t ? t.ToDisplayString() : $"{s.ContainingType?.ToDisplayString() ?? s.ContainingNamespace?.ToDisplayString()}.{(s is IMethodSymbol { MethodKind: MethodKind.Constructor } ? ".ctor" : s.Name)}";
        return new FactRef(External: Declarations.Of(s, module, name));
    }

    private static Resolved ResolveCall(SemanticModel model, ExpressionSyntax node, DeclarationIndex index, string unbound)
    {
        var info = model.GetSymbolInfo(node);
        if (info.Symbol is { } sym)
            return index.LocalIdOf(sym) is { } local ? new Resolved("resolved", FactRef.Sym(local), Detail: ThisDetail(model, node, sym, index, NonVirtualDetail(node, sym, ClosedDetail([DispatchedThrough(model, node, sym)])))) : new Resolved("resolved_external", External(sym));
        var candidates = info.CandidateSymbols.Select(index.LocalIdOf).OfType<string>().Distinct().Order(StringComparer.Ordinal).ToList();
        var why = new Dictionary<string, string> { ["why"] = $"the call does not bind: {info.CandidateReason}" };
        if (candidates.Count == 1 && info.CandidateSymbols.Length == 1) return new Resolved("candidate", Reason: "outside_capability", Candidates: candidates, Detail: why);
        if (candidates.Count > 1) return new Resolved("ambiguous", Reason: "outside_capability", Candidates: candidates, Detail: why);
        if (RecoverThroughProperty(model, node, index) is { } recovered) return recovered;
        var reason = Classify(model, node, unbound, info.CandidateReason);
        return new Resolved("unresolved", Reason: reason, Detail: reason == "outside_capability" && info.CandidateReason != CandidateReason.None ? new Dictionary<string, string> { ["why"] = $"the call does not bind: {info.CandidateReason}" } : null);
    }

    /// <summary>
    /// `x.Property.Method(...)` where `x` has no type (a lambda parameter of a delegate from a package that is not loaded): the property is
    /// found by name in the repository and its declared type gives the method. A name match, so the edge says it is inferred (FR023).
    /// </summary>
    private static Resolved? RecoverThroughProperty(SemanticModel model, ExpressionSyntax node, DeclarationIndex index)
    {
        if (ThroughProperty(node) is not var (owner, property, method, arguments)) return null;
        if (model.GetTypeInfo(owner).Type is { TypeKind: not TypeKind.Error }) return null;
        var targets = index.MethodsThroughProperty(property, method, arguments, MethodCap);
        if (targets.Count == 0) return null;
        var because = $"the receiver of {property} does not bind; its type is taken from the repository's only property of that name";
        // One target is an edge marked inferred, as the EF6 plural is; several are ambiguous, which a walk follows only when asked.
        return targets.Count == 1
            ? new Resolved("resolved", FactRef.Sym(targets[0]), Detail: new Dictionary<string, string> { ["inferred"] = because })
            : new Resolved("ambiguous", Reason: "outside_capability", Candidates: targets, Detail: new Dictionary<string, string> { ["why"] = because });
    }

    private const int MethodCap = 5;

    private static (ExpressionSyntax Owner, string Property, string Method, int Arguments)? ThroughProperty(SyntaxNode node) =>
        node is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Expression: MemberAccessExpressionSyntax { Expression: var owner, Name: IdentifierNameSyntax property }, Name: IdentifierNameSyntax method } } call
            ? (owner, property.Identifier.ValueText, method.Identifier.ValueText, call.ArgumentList.Arguments.Count)
            : null;

    /// <summary>What the name matches of each tree's calls answer: the one input of a file's facts that is read from projects its own does not reference.</summary>
    internal static IEnumerable<(SyntaxTree Tree, List<string> Answers)> NameMatches(IReadOnlyCollection<SyntaxTree> trees, DeclarationIndex index)
    {
        var answers = new Dictionary<(string, string, int), string>();
        var asked = trees.AsParallel().AsOrdered().Select(tree => (tree, calls: tree.GetRoot().DescendantNodes().Select(ThroughProperty).Where(c => c is not null)
            .Select(c => (c!.Value.Property, c.Value.Method, c.Value.Arguments)).Distinct().ToList()));
        foreach (var (tree, calls) in asked)
        {
            var found = new List<string>();
            foreach (var call in calls)
            {
                if (!answers.TryGetValue(call, out var answer)) answers[call] = answer = string.Join('\n', index.MethodsThroughProperty(call.Property, call.Method, call.Arguments, MethodCap));
                if (answer.Length > 0) found.Add($"{call.Property}.{call.Method}/{call.Arguments}\n{answer}");
            }
            if (found.Count > 0) yield return (tree, found);
        }
    }

    /// <summary>Why a call has no target, in the taxonomy of amendment A3.</summary>
    private static string Classify(SemanticModel model, ExpressionSyntax node, string unbound, CandidateReason candidateReason = CandidateReason.None)
    {
        var callee = node is InvocationExpressionSyntax inv ? inv.Expression : (node as ObjectCreationExpressionSyntax)?.Type;
        switch (callee)
        {
            case ElementAccessExpressionSyntax: return "dynamic_element_access";
            case MemberAccessExpressionSyntax access:
            {
                var receiver = model.GetTypeInfo(access.Expression).Type;
                if (receiver is { TypeKind: TypeKind.Dynamic }) return "untyped_receiver";
                if (receiver is null || receiver.TypeKind == TypeKind.Error) return access.Expression is InvocationExpressionSyntax ? "chained_callee" : unbound;
                // A member the known receiver type does not have, such as an extension method from a package that is not in the
                // cache (expression-tree helpers like Invoke or Expand), is an unknown name; a member that exists but does not bind is outside capability.
                return candidateReason == CandidateReason.None ? unbound : "outside_capability";
            }
            case null: return "outside_capability";
            default:
            {
                var t = model.GetTypeInfo(callee).Type;
                if (t is { TypeKind: TypeKind.Error }) return unbound;
                return callee is IdentifierNameSyntax or GenericNameSyntax ? "unknown_name" : "outside_capability";
            }
        }
    }

    private static readonly Regex ProjectReferenceRx = new("<ProjectReference\\s+Include=\"([^\"]+)\"[^>]*>", RegexOptions.CultureInvariant);
    private static readonly Regex PackageReferenceRx = new("<PackageReference\\s+Include=\"([^\"]+)\"[^>]*>", RegexOptions.CultureInvariant);
    private static readonly Regex ProjectRootRx = new("<Project[\\s>]", RegexOptions.CultureInvariant);

    /// <summary>Project symbols and their structure, with evidence in the project files.</summary>
    public static void ProjectFacts(IReadOnlyList<LoadedProject> projects, CapturedWorkspace ws, DeclarationIndex index, AnalyzeResult result)
    {
        var idByPath = new Dictionary<string, string>();
        foreach (var p in projects.Where(p => p.Static is not null))
        {
            var text = ws.ConfigText[p.ProjectPath];
            var bytes = File.ReadAllBytes(Path.Combine(ws.Root, p.ProjectPath));
            var at = StaticProject.Locate(text, bytes, ProjectRootRx);
            if (at is null) continue;
            var range = new FactRange(at.Value.Start, at.Value.End, at.Value.StartLine, at.Value.EndLine);
            var id = $"project:{p.ProjectPath}";
            idByPath[p.ProjectPath] = id;
            result.Symbols.Add(new FactSymbol(id, p.ProjectPath, "project", p.Name, p.Name, range, null));
            foreach (var tree in p.Trees)
                if (index.ModuleOf(index.PathOf(tree)!) is { } module)
                    result.Relationships.Add(new FactRelationship("contains", "configuration_adapter", FactRef.Sym(id), new FactSite(p.ProjectPath, range), "resolved", FactRef.Sym(module)));
        }
        foreach (var p in projects.Where(p => p.Static is not null && idByPath.ContainsKey(p.ProjectPath)))
        {
            var text = ws.ConfigText[p.ProjectPath];
            var bytes = File.ReadAllBytes(Path.Combine(ws.Root, p.ProjectPath));
            var source = idByPath[p.ProjectPath];
            for (var i = 0; i < p.Static!.ProjectReferences.Count; i++)
            {
                var at = StaticProject.Locate(text, bytes, ProjectReferenceRx, i);
                if (at is null) continue;
                var site = new FactSite(p.ProjectPath, new FactRange(at.Value.Start, at.Value.End, at.Value.StartLine, at.Value.EndLine));
                var target = p.Static.ProjectReferences[i];
                result.Relationships.Add(idByPath.TryGetValue(target, out var dep)
                    ? new FactRelationship("depends_on", "configuration_adapter", FactRef.Sym(source), site, "resolved", FactRef.Sym(dep))
                    : new FactRelationship("depends_on", "configuration_adapter", FactRef.Sym(source), site, "unresolved", Reason: "import_unresolved"));
            }
            for (var i = 0; i < p.Static.PackageReferences.Count; i++)
            {
                var at = StaticProject.Locate(text, bytes, PackageReferenceRx, i);
                if (at is null) continue;
                var (pkg, version) = p.Static.PackageReferences[i];
                var site = new FactSite(p.ProjectPath, new FactRange(at.Value.Start, at.Value.End, at.Value.StartLine, at.Value.EndLine));
                var detail = version is null ? null : new Dictionary<string, string> { ["version"] = version };
                result.Relationships.Add(new FactRelationship("depends_on_package", "configuration_adapter", FactRef.Sym(source), site, "resolved_external", FactRef.Ext("nuget", pkg), Detail: detail));
            }
            // A package a Directory.Build.props file adds is cited where that file adds it.
            foreach (var (pkg, version, props) in p.Static.InheritedPackageReferences)
            {
                if (!ws.ConfigText.TryGetValue(props, out var propsText)) continue;
                var at = StaticProject.Locate(propsText, File.ReadAllBytes(Path.Combine(ws.Root, props)), new Regex($"<PackageReference\\s+Include=\"{Regex.Escape(pkg)}\"[^>]*>", RegexOptions.CultureInvariant));
                if (at is null) continue;
                var site = new FactSite(props, new FactRange(at.Value.Start, at.Value.End, at.Value.StartLine, at.Value.EndLine));
                var detail = version is null ? null : new Dictionary<string, string> { ["version"] = version };
                result.Relationships.Add(new FactRelationship("depends_on_package", "configuration_adapter", FactRef.Sym(source), site, "resolved_external", FactRef.Ext("nuget", pkg), Detail: detail));
            }
        }
    }
}
