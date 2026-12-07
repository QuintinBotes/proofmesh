using System.Reflection;
using System.Runtime.Loader;
using Microsoft.CodeAnalysis;

namespace Proofmesh.Adapter.CSharp;

/// <summary>Information about one project, for extractors.</summary>
public sealed record ProjectFacts(string Name, string ProjectPath, string Directory);

/// <summary>An extension adds framework facts for one compilation. It must never run repository code.</summary>
public interface IExtractor
{
    string Id { get; }
    void Extract(ExtractionContext context);
    /// <summary>Called once after every project was extracted, for rules whose answer depends on several projects.</summary>
    void Finish() { }
}

/// <summary>
/// A built-in rule whose Finish reads what it gathered across files (#1196): each part of that state, and whether it is live, that is
/// whether Finish can relate anything from it. A warm process keeps such a rule's Finish when the files it reads again leave every part
/// that is live, or that they make live, as it was.
/// </summary>
internal interface IGathers
{
    IEnumerable<(bool Live, object State)> Parts { get; }
}

/// <summary>Dependency-injection registrations every rule shares, so constructor injection covers types any rule registers.</summary>
public sealed class ServiceRegistry
{
    /// <summary>Records which file touched which key, for a warm process's scoped framework stage (#1196); null when nothing records.</summary>
    internal FrameworkTrace? Trace { get; init; }
    internal TracedKeys Services { get; }
    /// <summary>The API versions of the first minimal-API route declared under each endpoint name.</summary>
    internal TracedMap<string> EndpointVersions { get; }
    internal TracedMap<(ExtractionContext Context, INamedTypeSymbol Type)> Constructed { get; }

    public ServiceRegistry()
    {
        Services = new(() => Trace, "svc");
        EndpointVersions = new(() => Trace, "ver");
        Constructed = new(() => Trace, "ctor");
    }
}

/// <summary>Request handlers and the calls that hand requests to them, which every rule shares, so a house dispatcher reaches the handlers the built-in mediator rule finds.</summary>
public sealed class DispatchRegistry
{
    internal FrameworkTrace? Trace { get; init; }
    internal TracedMap<List<string>> Handlers { get; }
    /// <summary>The Handle methods MediatR calls for each request, by request ID, beside the handler classes in Handlers.</summary>
    internal TracedMap<List<string>> HandleMethods { get; }

    public DispatchRegistry()
    {
        Handlers = new(() => Trace, "req");
        HandleMethods = new(() => Trace, "req");
    }
    internal List<(ExtractionContext Context, string Caller, SyntaxNode Site, string Request, string Rule)> Dispatches { get; } = [];
}

public sealed class ExtractionContext(Compilation compilation, ProjectFacts project, IReadOnlyList<SyntaxTree> trees, DeclarationIndex index, Action<FactSymbol> addSymbol, Action<FactRelationship> addRelationship, HashSet<string> declared, ServiceRegistry registry, DispatchRegistry dispatches)
{
    internal ServiceRegistry Registry => registry;
    internal DispatchRegistry Dispatches => dispatches;
    /// <summary>The local IDs of the framework symbols of a kind declared so far in the whole run (shared by every project).</summary>
    internal IEnumerable<string> Declared(string kind)
    {
        Trace?.Touch("fwkind", kind);
        return declared.Where(d => d.StartsWith($"fw#{kind}#", StringComparison.Ordinal));
    }

    /// <summary>Records where each fact and shared key of a warm process's run came from (#1196); null when nothing records.</summary>
    internal FrameworkTrace? Trace { get; init; }

    /// <summary>
    /// Records a call that hands a request to its handlers, by the request's static type. Call it during Extract; in Finish the built-in
    /// mediator rule relates the caller to every handler of exactly that type, or leaves the dispatch unresolved with its reason.
    /// </summary>
    public void Dispatch(string caller, SyntaxNode site, ITypeSymbol? request, string rule)
    {
        if (request is not INamedTypeSymbol { TypeKind: TypeKind.Class or TypeKind.Struct } type)
            Unresolved("dispatches_to", caller, site, "outside_capability", Frameworks.Rule(rule, "the request type is not statically known"));
        else if (LocalIdOf(type) is { } requestId)
        {
            dispatches.Dispatches.Add((this, caller, site, requestId, rule));
            Trace?.Entry(dispatches.Dispatches.Count - 1);
        }
        else Unresolved("dispatches_to", caller, site, "outside_capability", Frameworks.Rule(rule, "no handler of the request type is declared in the repository"));
    }

    /// <summary>
    /// Records a dependency-injection registration so the built-in rule finds constructor injections: the service, and the implementation
    /// when the container constructs it (not an instance or a factory). Call it during Extract; constructor injection is settled in Finish.
    /// </summary>
    public void RegisterService(string serviceId, INamedTypeSymbol? constructedImplementation = null)
    {
        registry.Services.Add(serviceId);
        if (constructedImplementation is not null && LocalIdOf(constructedImplementation) is { } id && registry.Constructed.TryAdd(id, (this, constructedImplementation))) Trace?.Entry(id);
    }

    public Compilation Compilation { get; } = compilation;
    public ProjectFacts Project { get; } = project;
    public IReadOnlyList<SyntaxTree> Trees { get; } = trees;
    internal Action<int>? TreeFinished { get; set; }
    /// <summary>The semantic models every rule of a project shares, so a body is bound once for all of them, not once per rule.</summary>
    internal IReadOnlyDictionary<SyntaxTree, SemanticModel>? Models { get; init; }

    /// <summary>The project's semantic model of a tree (accessibility ignored), shared by every rule that reads the tree.</summary>
    public SemanticModel Model(SyntaxTree tree) => Models?.GetValueOrDefault(tree) ?? Compilation.GetSemanticModel(tree, ignoreAccessibility: true);

    internal IEnumerable<SyntaxTree> VisitTrees()
    {
        for (var i = 0; i < Trees.Count; i++)
        {
            Trace?.Visit(Trees[i]);
            yield return Trees[i];
            TreeFinished?.Invoke(i + 1);
        }
        Trace?.Visit(null);
    }

    /// <summary>The local ID of a symbol declared in an indexed file, else null.</summary>
    public string? LocalIdOf(ISymbol symbol) => index.LocalIdOf(symbol);
    public string? PathOf(SyntaxTree tree) => index.PathOf(tree);
    /// <summary>What a .razor or .cshtml file generates (#881), or null for a tree that is not one.</summary>
    internal RazorTree? RazorOf(SyntaxTree tree) => index.RazorOf(tree);
    /// <summary>The local ID of the declaration that contains a node, or of its file's module for top-level code: the owner calls use.</summary>
    public string? OwnerOf(SyntaxNode node) => index.OwnerOf(node) ?? (PathOf(node.SyntaxTree) is { } path ? index.ModuleOf(path) : null);
    public FactRange RangeOf(SyntaxNode node) => index.RangeOf(node.SyntaxTree, node.Span);
    public FactRange RangeOf(Location location) => index.RangeOf(location.SourceTree!, location.SourceSpan);
    public void AddSymbol(FactSymbol symbol) => addSymbol(symbol);
    public void AddRelationship(FactRelationship relationship) => addRelationship(relationship);

    /// <summary>
    /// Declares a framework symbol (endpoint, table, message, channel, job, feature_flag, config_key, team, service) once per kind and
    /// qualified name across the whole run; the first declaring site is its evidence. Returns its local ID.
    /// </summary>
    public string Declare(string kind, string qualifiedName, SyntaxNode at, string? name = null, string? signature = null)
    {
        var id = $"fw#{kind}#{qualifiedName}";
        Trace?.Touch("fw", id);
        if (declared.Add(id)) addSymbol(new FactSymbol(id, PathOf(at.SyntaxTree)!, kind, name ?? qualifiedName, qualifiedName, RangeOf(at), signature));
        return id;
    }

    /// <summary>A resolved framework relationship between two local symbols, citing the syntax that establishes it.</summary>
    public void Relate(string type, string source, SyntaxNode site, string target, IReadOnlyDictionary<string, string>? detail = null) =>
        addRelationship(new FactRelationship(type, "framework_adapter", FactRef.Sym(source), Site(site), "resolved", FactRef.Sym(target), Detail: detail));

    /// <summary>A framework relationship whose target the rules cannot determine statically, with its reason.</summary>
    public void Unresolved(string type, string source, SyntaxNode site, string reason, IReadOnlyDictionary<string, string>? detail = null) =>
        addRelationship(new FactRelationship(type, "framework_adapter", FactRef.Sym(source), Site(site), "unresolved", Reason: reason, Detail: detail));

    private FactSite Site(SyntaxNode node) => new(PathOf(node.SyntaxTree)!, RangeOf(node));
}

/// <summary>A key set whose adds ("svc+") and lookups ("svc?") a warm process records by file (#1196).</summary>
internal sealed class TracedKeys(Func<FrameworkTrace?> trace, string kind) : HashSet<string>(StringComparer.Ordinal)
{
    public new bool Add(string key) { trace()?.Touch(kind + "+", key); return base.Add(key); }
    public new bool Contains(string key) { trace()?.Touch(kind + "?", key); return base.Contains(key); }
}

/// <summary>A map whose every access a warm process records by file and key (#1196).</summary>
internal sealed class TracedMap<T>(Func<FrameworkTrace?> trace, string kind) : Dictionary<string, T>(StringComparer.Ordinal)
{
    private string Touch(string key) { trace()?.Touch(kind, key); return key; }
    public new bool TryGetValue(string key, [System.Diagnostics.CodeAnalysis.MaybeNullWhen(false)] out T value) => base.TryGetValue(Touch(key), out value);
    public new bool ContainsKey(string key) => base.ContainsKey(Touch(key));
    public new bool TryAdd(string key, T value) => base.TryAdd(Touch(key), value);
    public new T this[string key] { get => base[Touch(key)]; set => base[Touch(key)] = value; }
}

internal static class ExtensionLoader
{
    /// <summary>Loads IExtractor implementations from the assemblies the repository configuration names. Installing one is trusting its code.</summary>
    public static IReadOnlyList<IExtractor> Load(IEnumerable<string> paths, List<Diagnostic> diagnostics)
    {
        var extractors = new List<IExtractor>();
        foreach (var path in paths)
        {
            try
            {
                var assembly = AssemblyLoadContext.Default.LoadFromAssemblyPath(Path.GetFullPath(path));
                foreach (var type in assembly.GetTypes().Where(t => typeof(IExtractor).IsAssignableFrom(t) && t is { IsAbstract: false, IsInterface: false }))
                    extractors.Add((IExtractor)Activator.CreateInstance(type)!);
            }
            catch (Exception ex) when (ex is IOException or BadImageFormatException or ReflectionTypeLoadException or MissingMethodException)
            {
                diagnostics.Add(new Diagnostic("error", $"extension {path} failed to load: {ex.Message}"));
            }
        }
        return extractors;
    }
}
