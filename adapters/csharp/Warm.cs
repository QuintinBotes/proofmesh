using System.Security.Cryptography;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// What a warm process keeps between the indexes of one repository (#1164): each .cs file's parsed tree, the reference assemblies it read,
/// and each project's compilation. A tree is reused only for the same bytes and parse options, a reference only while its file is the
/// same, and a compilation only over the same files and references, a changed file's tree replaced in place; so an index reads what a
/// cold one reads. Everything is dropped when a file that shapes the projects changes (<see cref="ShapeOf"/>), and after any index that
/// did not end with shutdown.
/// </summary>
public sealed class WarmCache
{
    private string shape = "";
    private Dictionary<string, (byte[] Hash, CSharpParseOptions Parse, SyntaxTree Tree, string? Stamp)> trees = new(StringComparer.Ordinal), treesNow = new(StringComparer.Ordinal);
    private readonly Dictionary<string, (string Stamp, MetadataReference Reference)> references = new(StringComparer.Ordinal);
    private Dictionary<string, Compilation> compilations = new(StringComparer.Ordinal), compilationsNow = new(StringComparer.Ordinal);

    /// <summary>The declaration index of the last index, kept with its trees (#1194).</summary>
    public DeclarationIndex? Index;

    /// <summary>What the last index's framework stage found, and the files and projects it read (#1196).</summary>
    public FrameworkRun? Framework;

    public void Clear()
    {
        shape = "";
        Index = null; Framework = null;
        trees.Clear(); treesNow.Clear(); references.Clear(); compilations.Clear(); compilationsNow.Clear();
    }

    /// <summary>Starts an index of the workspace this shape names: what was kept for another shape is dropped.</summary>
    public void Begin(string shapeNow)
    {
        if (shapeNow != shape) Clear();
        shape = shapeNow;
        treesNow.Clear(); compilationsNow.Clear();
    }

    /// <summary>Ends a load: only the trees and compilations this index used are kept for the next.</summary>
    public void End()
    {
        (trees, treesNow) = (treesNow, trees);
        (compilations, compilationsNow) = (compilationsNow, compilations);
        treesNow.Clear(); compilationsNow.Clear();
    }

    /// <summary>
    /// What decides how the projects load, beside the source files' text: the analysis mode, the root, the adapter's configuration, every
    /// project, props, targets, solution, global.json and nuget.config file, each project's packages.lock.json, and every source file that is
    /// not a .cs file (a Razor file reads the imports files around it). Adding or removing a .cs file changes none of it.
    /// </summary>
    public static string ShapeOf(string mode, CapturedWorkspace ws, string? config)
    {
        var text = new StringBuilder().Append(mode).Append('\0').Append(ws.Root).Append('\0').Append(config).Append('\0');
        foreach (var (path, content) in ws.ConfigText.OrderBy(c => c.Key, StringComparer.Ordinal)) text.Append(path).Append('\0').Append(content).Append('\0');
        foreach (var f in ws.SourceFiles.Where(f => !f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)).Order(StringComparer.Ordinal)) text.Append(f).Append('\0');
        // A lock file is not captured, so it is read here: its time and size stand for its text.
        foreach (var dir in ws.ConfigText.Keys.Select(p => System.IO.Path.GetDirectoryName(p) ?? "").Append("").Distinct().Order(StringComparer.Ordinal))
            if (new FileInfo(System.IO.Path.Combine(ws.Root, dir, "packages.lock.json")) is { Exists: true } lockFile) text.Append(dir).Append(" lock ").Append(lockFile.Length).Append(' ').Append(lockFile.LastWriteTimeUtc.Ticks).Append('\0');
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text.ToString())));
    }

    /// <summary>The tree of a file: the last index's when the bytes and parse options are the same, else <paramref name="parse"/>'s.</summary>
    public SyntaxTree Tree(string path, byte[] bytes, CSharpParseOptions options, Func<SyntaxTree> parse, string? stamp = null)
    {
        var hash = SHA256.HashData(bytes);
        var tree = trees.TryGetValue(path, out var kept) && kept.Parse.Equals(options) && kept.Hash.AsSpan().SequenceEqual(hash) ? kept.Tree : parse();
        treesNow[path] = (hash, options, tree, stamp);
        return tree;
    }

    /// <summary>
    /// A file's size and time when they say its bytes are those last read (#1194), else null. Taken before the read, so a write during it
    /// shows next time; and null for a file written within two seconds of now, which a second write in the same tick could leave alike.
    /// </summary>
    public static string? Stamp(string file) => new FileInfo(file) is { Exists: true } f && f.LastWriteTimeUtc < DateTime.UtcNow.AddSeconds(-2) ? $"{f.Length} {f.LastWriteTimeUtc.Ticks}" : null;

    /// <summary>The last index's tree of a file whose size and time are those it was read at, with the same parse options; null to read it.</summary>
    public SyntaxTree? Unread(string path, string file, CSharpParseOptions options)
    {
        if (!trees.TryGetValue(path, out var kept) || kept.Stamp is null || !kept.Parse.Equals(options) || Stamp(file) != kept.Stamp) return null;
        treesNow[path] = kept;
        return kept.Tree;
    }

    /// <summary>A reference assembly, read again when it or its documentation file changed on disk.</summary>
    public MetadataReference Reference(string dll)
    {
        var xml = new FileInfo(System.IO.Path.ChangeExtension(dll, ".xml"));
        var file = new FileInfo(dll);
        var stamp = $"{file.Length} {file.LastWriteTimeUtc.Ticks} {(xml.Exists ? $"{xml.Length} {xml.LastWriteTimeUtc.Ticks}" : "-")}";
        if (references.TryGetValue(dll, out var kept) && kept.Stamp == stamp) return kept.Reference;
        var reference = Declarations.Reference(dll);
        references[dll] = (stamp, reference);
        return reference;
    }

    /// <summary>
    /// A project's compilation over these trees and references, in this order. The last index's is reused when its files are the same:
    /// each tree whose text changed is replaced in place, and the references are swapped when a referenced project's compilation changed.
    /// A file added or removed builds the compilation anew from the kept trees, so the trees stay in a cold load's order.
    /// </summary>
    public Compilation Compilation(string key, string name, IReadOnlyList<SyntaxTree> all, IReadOnlyList<MetadataReference> refs)
    {
        Compilation? c = null;
        if (compilations.TryGetValue(key, out var old) && old.AssemblyName == name && old.SyntaxTrees.ToList() is var kept && kept.Count == all.Count
            && kept.Zip(all).All(t => t.First == t.Second || t.First.FilePath.Length > 0 && t.First.FilePath == t.Second.FilePath))
        {
            c = old.References.SequenceEqual(refs) ? old : old.WithReferences(refs);
            foreach (var (was, now) in kept.Zip(all).Where(t => t.First != t.Second)) c = c.ReplaceSyntaxTree(was, now);
        }
        return compilationsNow[key] = c ?? CSharpCompilation.Create(name, all, refs, NoExecutionLoader.Options);
    }
}

/// <summary>
/// Where each framework fact of a run came from (#1196): the file whose reading emitted it in a rule's Extract, the file whose registration or
/// dispatch a Finish entry relates, or none for a rule's Finish over all it gathered; and its place in the order a whole run emits facts, so
/// facts kept from one run and facts emitted again in the next stand in a cold run's order. Beside it, the shared keys each file touched: a
/// service registered ("svc+") or looked up ("svc?"), an implementation constructed, a request handled or dispatched, a framework symbol
/// declared, an endpoint's versions, and a kind of framework symbol a Finish listed.
/// </summary>
public sealed class FrameworkTrace(DeclarationIndex index)
{
    /// <summary>A fact's file (null for a Finish over all a rule gathered) and its place in a run: compared item by item, a prefix first.</summary>
    public readonly record struct Origin(string? File, int[] Order);

    public static readonly IComparer<int[]> InOrder = Comparer<int[]>.Create((a, b) =>
    {
        for (var i = 0; i < Math.Min(a.Length, b.Length); i++) if (a[i] != b[i]) return a[i].CompareTo(b[i]);
        return a.Length.CompareTo(b.Length);
    });

    public List<(FactSymbol Fact, Origin From)> Symbols { get; } = [];
    public List<(FactRelationship Fact, Origin From)> Relationships { get; } = [];
    /// <summary>Each file's touched keys, as "kind\0key"; "" holds those of a Finish that names no file.</summary>
    public Dictionary<string, HashSet<string>> Touches { get; } = new(StringComparer.Ordinal);
    /// <summary>The numbers of the rules that touched each key, for the debug log (#1224).</summary>
    public Dictionary<string, SortedSet<int>> Rules { get; } = new(StringComparer.Ordinal);
    private readonly Dictionary<object, Origin> entries = [];
    private IReadOnlyDictionary<SyntaxTree, int> places = new Dictionary<SyntaxTree, int>();
    private int project, rule, seq, unknown;
    private string? file;
    private int[] at = [];

    /// <summary>Rule number <paramref name="rule"/> reads project number <paramref name="project"/>, whose trees stand at these places.</summary>
    internal void Extracting(int project, int rule, IReadOnlyDictionary<SyntaxTree, int> places)
    {
        (this.project, this.rule, this.places) = (project, rule, places);
        Place(null, -1);
    }

    /// <summary>The rule reads this tree, or has read its last (null).</summary>
    internal void Visit(SyntaxTree? tree) => Place(tree, tree is null ? int.MaxValue : places.GetValueOrDefault(tree, -1));

    private void Place(SyntaxTree? tree, int place) => (file, at, seq) = (tree is null ? null : index.PathOf(tree), [0, project, rule, place], 0);

    // A Finish relates its entries in the order they were made (in a rule's Extract, or in an earlier Finish), then what it gathered.
    internal void Finishing(int rule) => (this.rule, file, at, seq) = (rule, null, [1, rule, int.MaxValue], 0);

    /// <summary>A Finish reads one entry: what it relates and looks up is that of the file that made the entry.</summary>
    internal void Enter(object entry)
    {
        if (entries.TryGetValue(entry, out var e)) (file, at) = (e.File, [1, rule, .. e.Order]);
        else (file, at) = (null, [1, rule, 2, unknown++]);
        seq = 0;
    }

    /// <summary>A Finish relates what follows to all it gathered, not to one file.</summary>
    internal void Gathered() => (file, at, seq) = (null, [1, rule, int.MaxValue], 0);

    internal void Entry(object entry) => entries[entry] = new(file, Next());

    internal void Touch(string kind, string key)
    {
        if (!Touches.TryGetValue(file ?? "", out var keys)) Touches[file ?? ""] = keys = new(StringComparer.Ordinal);
        keys.Add($"{kind}\0{key}");
        (Rules.TryGetValue($"{kind}\0{key}", out var by) ? by : Rules[$"{kind}\0{key}"] = []).Add(rule);
    }

    internal void Symbol(FactSymbol s) => Symbols.Add((s, new(file, Next())));
    internal void Relationship(FactRelationship r) => Relationships.Add((r, new(file, Next())));

    private int[] Next() => [.. at, seq++];
}

/// <summary>
/// The framework stage of a warm process's last index (#1196): its facts with their trace, each file's tree and project, each project's files
/// and reference assemblies in order. The next index reads again only the files an edit reaches (<see cref="Plan"/>, <see cref="Run"/>):
/// the changed files, a .cs file added or removed among them, read against an empty file; the files that bind against a declaration they changed, followed by name (<see cref="Surfaces"/>); the files whose
/// facts cite one of those; and every file that shares a key with one read again (a constructed implementation, a request, a framework
/// symbol, an endpoint's versions), or reads a key that a changed file, or one that binds a changed declaration, writes (a view location
/// list, a view forwarder's or DI wrapper's body, which a reader binds from the compilation itself, so a reader reaches no writer: #1252), or looks up a service whose registration comes or goes. Their facts are emitted again, every other
/// fact is kept. EF models and Refit clients relate each mapping and call to the file that registered it and share keys by entity, context
/// and client, so their Finish runs again over the files read again (#1196). Conventional routes and assembly scans relate each action's
/// routes and each class's matches to its file, which reads every route or scan it rests on again with it ("gather?"); a route or scan
/// whose provision changed ("gather+") reads every action or class again. A rule whose Finish reads what it gathered across files
/// (EF migrations) must gather from those files what it gathered before, and nothing when a
/// declaration changed; its Finish is kept, and a file read again that a fact of it cites or a key of it touches runs the whole stage. Anything else (a project or its references changed, a file in several projects or moved between them, an edited Razor file other than one
/// whose edit kept its generated C# outside method bodies, a rule that failed, more than half the files) runs the whole stage. A file that holds part of
/// a type split across files is read again with every other part, so the facts its parts emit together are emitted again in a whole run's order (#1261).
/// </summary>
public sealed record FrameworkRun(AnalyzeResult Facts, FrameworkTrace Trace, Dictionary<string, (SyntaxTree Tree, LoadedProject Project)> Files, List<(string Project, List<string?> Paths, List<MetadataReference> Metadata)> Projects, HashSet<string> Shared, bool[] Live)
{
    public static FrameworkRun Of(FrameworkTrace trace, List<LoadedProject> projects, DeclarationIndex index, bool[] live)
    {
        var facts = new AnalyzeResult();
        facts.Symbols.AddRange(trace.Symbols.Select(s => s.Fact));
        facts.Relationships.AddRange(trace.Relationships.Select(r => r.Fact));
        var (files, shapes, shared) = Layout(projects, index);
        return new(facts, trace, files, shapes, shared, live);
    }

    private static (Dictionary<string, (SyntaxTree Tree, LoadedProject Project)>, List<(string Project, List<string?> Paths, List<MetadataReference> Metadata)>, HashSet<string>) Layout(List<LoadedProject> projects, DeclarationIndex index)
    {
        var files = new Dictionary<string, (SyntaxTree Tree, LoadedProject Project)>(StringComparer.Ordinal);
        // A file in several projects is read by each, so a change it reaches runs the whole stage.
        var shared = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in projects) foreach (var t in p.Trees.Distinct()) if (index.PathOf(t) is { } path && !files.TryAdd(path, (t, p))) shared.Add(path);
        return (files, projects.Select(p => ($"{p.ProjectPath}\0{p.Name}", p.Trees.Select(index.PathOf).ToList(), p.Compilation.References.Where(r => r is not CompilationReference).ToList())).ToList(), shared);
    }

    /// <summary>A rule whose Finish reads what it gathered itself, rather than only the keys the trace follows (dependency injection, MediatR, typed executors).</summary>
    internal static bool Gathers(IExtractor x) => x is not (DependencyInjection or MediatR or TypedExecutors or EntityFramework or RefitClients or AspNetCore or AssemblyScans) && x.GetType().GetMethod("Finish", Type.EmptyTypes) is { } finish && finish.DeclaringType == x.GetType();

    /// <summary>
    /// What an index reads again of this run, worked out while the index still holds the declarations of the files as they were. <paramref name="Writes"/>
    /// holds, for each file read because it writes a name the edit changed, that name and the edited file that declares it (#1270).
    /// </summary>
    public sealed record Scope(Dictionary<string, (SyntaxTree Tree, LoadedProject Project)> Files, List<(string Project, List<string?> Paths, List<MetadataReference> Metadata)> Projects, HashSet<string> Shared,
        List<string> Changed, HashSet<string> Read, HashSet<string> Probed, bool Declarations, Dictionary<string, (string Dump, bool Live)[]> Before, HashSet<string> Markup,
        Dictionary<string, (string Edited, string Name)>? Writes = null);

    /// <summary>The files an edit reaches, or null when the whole stage must run again.</summary>
    public Scope? Plan(List<LoadedProject> projects, DeclarationIndex index, Func<List<IExtractor>> rules)
    {
        var (files, shapes, shared) = Layout(projects, index);
        if (shapes.Count != Projects.Count) return Stop<Scope>("the projects changed");
        for (var i = 0; i < Projects.Count; i++)
            if (shapes[i].Project != Projects[i].Project || !shapes[i].Metadata.SequenceEqual(Projects[i].Metadata)) return Stop<Scope>("the projects changed");
        // A .cs file added or removed is read like a changed one, against an empty file; the files after it in its project move (#1196).
        var changed = new List<string>();
        foreach (var (path, (tree, project)) in files)
        {
            if (!Files.TryGetValue(path, out var was)) changed.Add(path);
            else if (was.Project.Compilation.AssemblyName != project.Compilation.AssemblyName) return Stop<Scope>($"{path} moved to another project");
            else if (was.Tree != tree) changed.Add(path);
        }
        changed.AddRange(Files.Keys.Where(p => !files.ContainsKey(p)));
        if (changed.FirstOrDefault(p => files.ContainsKey(p) != Files.ContainsKey(p) && (Razor.IsRazor(p) || Shared.Contains(p) || shared.Contains(p))) is { } odd)
            return Stop<Scope>($"{(Razor.IsRazor(odd) ? "a Razor file" : "a file in several projects")} was {(files.ContainsKey(odd) ? "added" : "removed")}: {odd}");
        (SyntaxTree? Was, SyntaxTree? Now, LoadedProject Project) At(string path) =>
            (Files.TryGetValue(path, out var w) ? w.Tree : null, files.TryGetValue(path, out var n) ? n.Tree : null, w.Project ?? n.Project);
        // What a fact emitted outside any file's reading rests on is not known.
        if (Trace.Symbols.Any(s => s.From.File is null && s.From.Order[0] == 0) || Trace.Relationships.Any(r => r.From.File is null && r.From.Order[0] == 0)) return Stop<Scope>("a fact was emitted outside any file");
        HashSet<string> types = new(StringComparer.Ordinal), holders = new(StringComparer.Ordinal), members = new(StringComparer.Ordinal);
        var declarations = false;
        // The Razor files whose edit left their generated C# the same outside method bodies: markup, and code in `@{ }` blocks and statements (#1240).
        var markup = new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in changed)
        {
            var (was, now, project) = At(path);
            // The other files of its project, as they are where the file is (added) or was (removed).
            var others = (now is null ? Files : files).Values.Where(f => f.Project.Compilation.AssemblyName == project.Compilation.AssemblyName && f.Tree != (now ?? was)).Select(f => f.Tree);
            switch (was is null ? Surfaces.Added(now!, others, types, holders, members) : now is null ? Surfaces.Added(was, others, types, holders, members) : Surfaces.Edit(was, now, types, holders, members))
            {
                case null: return Stop<Scope>("a declaration other files bind without writing its name changed");
                case true: declarations = true; break;
                case false when was is not null && now is not null && Razor.IsRazor(path): markup.Add(path); break;
            }
        }
        var probed = changed.ToHashSet(StringComparer.Ordinal);
        // For each file read because it writes a name the edit changed, that name and the edited file that declares it, for the chain in a fallback reason (#1270).
        var writes = new Dictionary<string, (string Edited, string Name)>(StringComparer.Ordinal);
        if (declarations)
        {
            // A file binds a declaration only in its own project or in one that references it, so names in other projects are not reached.
            var near = changed.Select(p => At(p).Project.Compilation.AssemblyName ?? "").ToHashSet(StringComparer.Ordinal);
            for (var grew = true; grew;)
            {
                grew = false;
                foreach (var p in projects)
                    if (!near.Contains(p.Compilation.AssemblyName ?? "") && p.Compilation.References.OfType<CompilationReference>().Any(r => near.Contains(r.Compilation.AssemblyName ?? ""))) grew = near.Add(p.Compilation.AssemblyName ?? "");
            }
            var reached = files.Where(f => near.Contains(f.Value.Project.Compilation.AssemblyName ?? "")).ToList();
            Surfaces.Close(reached.Select(f => Surfaces.Of(f.Value.Tree)).ToList(), types, holders, members);
            var named = types.Concat(holders).Concat(members).ToList();
            foreach (var (path, (tree, _)) in reached)
                if (named.FirstOrDefault(Surfaces.Of(tree).Names.Contains) is { } name)
                {
                    probed.Add(path);
                    writes.TryAdd(path, (changed.FirstOrDefault(c => At(c) is var (cw, cn, _) && (cn ?? cw) is { } ct && (Surfaces.Of(ct).Types.Any(x => x.Name == name) || Surfaces.Of(ct).Members.Any(x => x.Name == name))) ?? changed[0], name));
                }
        }
        // A fact that cites a file read again is emitted again, by the file whose reading emitted it; one a Finish emitted over all it gathered is not.
        var read = new HashSet<string>(probed, StringComparer.Ordinal);
        var ids = rules().Select(x => x.Id).ToList();
        string? fan = null;
        bool Cites(string? path) => path is not null && probed.Contains(path);
        string? Home(FactRef? r) => r?.File ?? (r?.Symbol is { } id ? index.PathOfId(id) : null);
        foreach (var (cited, from, view) in Trace.Symbols.Select(s => (Cited: s.Fact.Path, s.From, View: false)).Concat(Trace.Relationships.Select(r => (Cited: new[] { r.Fact.Site.Path, Home(r.Fact.Source), Home(r.Fact.Target) }.FirstOrDefault(Cites), r.From, View: r.Fact.Detail?.GetValueOrDefault("rule") == "mvc_view"))))
        {
            if (!Cites(cited)) continue;
            if (from.File is null) return Stop<Scope>($"a Finish over all a rule gathered cites {cited} (rule {ids[RuleOf(from)]})");
            // A controller renders a view by the view's path and class, which an edit to the view's markup leaves as they were.
            if (view && markup.Contains(cited!)) continue;
            if (read.Add(from.File)) fan ??= $"{from.File}, whose facts of rule {ids[RuleOf(from)]} cite {cited}";
        }
        if (read.Count * 2 > files.Count) return Stop<Scope>($"an edit reaches more than half the files ({read.Count} of {files.Count}), first {fan ?? $"{probed.First()}, which writes a name the edit changed"}");
        var before = new Dictionary<string, (string Dump, bool Live)[]>(StringComparer.Ordinal);
        foreach (var path in probed)
            if (At(path) is var (was, _, project) && Dumps(project, was is null ? [] : [was], index, rules()) is { } dumps) before[path] = dumps;
            else return Stop<Scope>($"a rule failed on {path}");
        return new(files, shapes, shared, changed, read, probed, declarations, before, markup, writes);
    }

    /// <summary>
    /// The stage with the files of <paramref name="scope"/> read again and the facts of every other file kept, or null when it cannot be
    /// scoped. <paramref name="bound"/> is how many files the rules read.
    /// </summary>
    /// <summary>The files a warm run read again beyond those the edit named, each with the key it reads (#1263); the host drains it into the debug log.</summary>
    internal static readonly System.Collections.Concurrent.ConcurrentQueue<string> Bound = new();

    public FrameworkRun? Run(Scope scope, List<LoadedProject> projects, DeclarationIndex index, Func<List<IExtractor>> rules, Action<SemanticModel> bind, Func<bool> pressed, out int bound)
    {
        bound = 0;
        if (scope.Changed.Count == 0) return this with { Files = scope.Files, Projects = scope.Projects, Shared = scope.Shared };
        var touchers = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        foreach (var (file, keys) in Trace.Touches) foreach (var k in keys) (touchers.TryGetValue(k, out var l) ? l : touchers[k] = []).Add(file);
        // Keys whose readers depend on every file that touches them: a constructed implementation's first registration, a request's
        // handlers and dispatches, a framework symbol's first declaration, an endpoint's versions, an EF entity's mappings, an EF6
        // context's conventions, a Refit client's registrations and calls. A service is a set: what other files registered is registered
        // again unread, and only its readers follow a registration that comes or goes.
        static bool Shares(string key) => key.StartsWith("ctor\0", StringComparison.Ordinal) || key.StartsWith("req\0", StringComparison.Ordinal) || key.StartsWith("fw\0", StringComparison.Ordinal) || key.StartsWith("ver\0", StringComparison.Ordinal)
            || key.StartsWith("ef\0", StringComparison.Ordinal) || key.StartsWith("efctx\0", StringComparison.Ordinal) || key.StartsWith("refit\0", StringComparison.Ordinal);
        // Keys read across files: a writer ("fw+") brings in every reader ("fw?") of its key only when what it writes may have changed (its file
        // changed or binds a declaration that did); a writer read again for another key writes what it wrote, and a reader brings in nothing (#1252).
        // A body edit to a writer still brings its readers in: an "fw+" key names no content, and a reader binds the writer's body itself (#1263).
        string? Joins(string key, string file) => Shares(key) ? key : key.StartsWith("fw+\0", StringComparison.Ordinal) && scope.Probed.Contains(file) ? $"fw?\0{key[4..]}" : null;
        // A constructor whose calls a Finish over all a rule gathered reads (an EF table name built from its argument): only that Finish follows it.
        static bool Watched(string key) => key.StartsWith("efnew\0", StringComparison.Ordinal);
        // A file whose Finish facts rest on every file that provides a set ("gather?\0set": an action on the conventional routes, a class on
        // the assembly scans of its assembly) reads them all again with it; a provider ("gather+\0set\0what it provides") whose provision
        // changed brings in every file that rests on the set, and only then (#1196).
        static string? Provided(string key) => key.StartsWith("gather+\0", StringComparison.Ordinal) ? key[8..key.IndexOf('\0', 8)] : null;
        var providers = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var (file, keys) in Trace.Touches) foreach (var k in keys) if (Provided(k) is { } set) (providers.TryGetValue(set, out var l) ? l : providers[set] = new(StringComparer.Ordinal)).Add(file);
        IEnumerable<string> Gather(string key) => key.StartsWith("gather?\0", StringComparison.Ordinal) ? providers.GetValueOrDefault(key[8..]) ?? [] : [];
        var read = new HashSet<string>(scope.Read, StringComparer.Ordinal);
        // The key that brought each file read again, for the debug log (#1224).
        var via = new Dictionary<string, string>(StringComparer.Ordinal);
        // The file that touched that key, for the chain in a fallback reason (#1244).
        var from = new Dictionary<string, string>(StringComparer.Ordinal);
        // How an edit reached a key: the edited file, then each key and the file it came through ("via A.cs → fw#type#A → fw#table#A"); a file
        // read because it writes a name the edit changed stands as the edited file and that name ("via A.cs → A → req ...", #1270).
        string Chain(string file, string k)
        {
            var steps = new List<string> { k.Replace((char)0, (char)32) };
            for (var cur = file; cur.Length > 0 && steps.Count < 8; cur = from.GetValueOrDefault(cur) ?? "")
            {
                if (scope.Changed.Contains(cur) || !via.TryGetValue(cur, out var through))
                {
                    if (!scope.Changed.Contains(cur) && scope.Writes is { } byName && byName.TryGetValue(cur, out var wrote)) { steps.Add(wrote.Name); steps.Add(System.IO.Path.GetFileName(wrote.Edited)); }
                    else steps.Add(System.IO.Path.GetFileName(cur));
                    break;
                }
                steps.Add(through.Replace((char)0, (char)32));
            }
            steps.Reverse();
            return $" via {string.Join(" → ", steps)}";
        }
        var parts = index.PartIds();
        // The files that hold each split type's parts (#1261).
        var partFiles = scope.Files.Where(f => parts.Contains(f.Value.Tree)).SelectMany(f => parts[f.Value.Tree].Select(id => (Id: id, Path: f.Key))).ToLookup(x => x.Id, x => x.Path);
        var template = rules();
        var ids = template.Select(x => x.Id).ToList();
        string Key(string k) => $"{k.Replace((char)0, (char)32)} (rule {string.Join(", ", (Trace.Rules.GetValueOrDefault(k) ?? []).Select(r => ids[r]))})";
        var gathering = Enumerable.Range(0, template.Count).Where(i => Gathers(template[i])).ToList();
        // Must a body edit to a class bind the files that scan its assembly? No (#1263): a class's matches read only its name, bases and
        // assembly and each scan's sites, assemblies and filter, and with no declaration changed anywhere such an edit leaves all of them as
        // they were (what a scan's assemblies follow into another file is a property or field initializer, outside bodies). So the edited
        // file keeps its matches from the last run and its scans' files are not bound for it, unless one of them is read again anyway, a
        // scan of its assembly runs, or its own scan sites moved; then they are all read again with it, as before.
        // shortcut: an action's conventional routes ("gather? route#") still bind every file that maps one; do the same if a retest shows them.
        var scanRule = template.FindIndex(x => x is AssemblyScans);
        var keeps = new Dictionary<string, string>(StringComparer.Ordinal);
        var unkept = new HashSet<string>(StringComparer.Ordinal);
        bool Keeps(string f, string k)
        {
            if (scope.Declarations || !k.StartsWith("gather?\0scan#", StringComparison.Ordinal) || !scope.Changed.Contains(f) || !Files.ContainsKey(f) || !scope.Files.ContainsKey(f) || unkept.Contains(f)) return false;
            keeps[f] = k[8..];
            return true;
        }
        bool Matched(FactRelationship r, FrameworkTrace.Origin o) => o.Order is [1, var rule, ..] && rule == scanRule && r.Detail?.GetValueOrDefault("rule") == "assembly_scan_match";
        // The places of a file's scan sites, which fix the places of its classes (a class makes no fact but its matches).
        List<string> Sites(FrameworkTrace t, string f, Func<FrameworkTrace.Origin, FrameworkTrace.Origin> at) =>
            t.Relationships.Where(r => r.From.File == f && r.From.Order is [1, var rule, ..] && rule == scanRule && !Matched(r.Fact, r.From)).Select(r => string.Join(',', at(r.From).Order[..^1])).Distinct().ToList();
        // Each file's place in its project, when a file was added or removed (null when no project's files changed).
        var places = scope.Projects.Select(p => p.Paths).SequenceEqual(Projects.Select(p => p.Paths), PathsEqual) ? null
            : scope.Projects.Select(p => { var d = new Dictionary<string, int>(StringComparer.Ordinal); for (var i = 0; i < p.Paths.Count; i++) if (p.Paths[i] is { } path) d.TryAdd(path, i); return d; }).ToList();
        var models = new System.Collections.Concurrent.ConcurrentDictionary<SyntaxTree, SemanticModel>();
        var readTrees = new HashSet<SyntaxTree>();
        var registered = touchers.Keys.Where(k => k.StartsWith("svc+\0", StringComparison.Ordinal)).Select(k => k[5..]).ToHashSet(StringComparer.Ordinal);
        FrameworkTrace now;
        for (var round = 0; ; round++)
        {
            for (var grew = true; grew;)
            {
                grew = false;
                foreach (var f in read.ToList())
                {
                    if (scope.Files.TryGetValue(f, out var held))
                        foreach (var id in parts[held.Tree])
                            foreach (var g in partFiles[id])
                                if (read.Add(g)) (grew, via[g], from[g]) = (true, $"part\0{id}", f);
                    foreach (var k in Trace.Touches.GetValueOrDefault(f) ?? [])
                        if (Watched(k) && touchers[k].Contains("")) return Stop<FrameworkRun>($"a Finish over all a rule gathered touches {Key(k)}{Chain(f, k)}");
                        else if (Joins(k, f) is { } j)
                            foreach (var g in touchers.GetValueOrDefault(j) ?? [])
                            {
                                if (g.Length == 0) return Stop<FrameworkRun>($"a Finish over all a rule gathered touches {Key(j)}{Chain(f, k)}");
                                if (read.Add(g)) (grew, via[g], from[g]) = (true, k, f);
                            }
                        else if (!Keeps(f, k)) foreach (var g in Gather(k)) if (read.Add(g)) (grew, via[g], from[g]) = (true, k, f);
                }
            }
            if (Reach() is { } why) return Stop<FrameworkRun>(why);
            var seeded = registered.Where(k => touchers[$"svc+\0{k}"].Any(f => !read.Contains(f))).ToList();
            if (Rerun(read, seeded) is not { } run) return null;
            now = run;
            var ran = read.ToList();
            var more = false;
            foreach (var (f, keys) in now.Touches)
                foreach (var k in keys)
                    if (Watched(k) && touchers.TryGetValue(k, out var watching) && watching.Contains("")) return Stop<FrameworkRun>($"a Finish over all a rule gathered touches {Key(k)}{Chain(f, k)}");
                    else if (Joins(k, f) is { } j && touchers.TryGetValue(j, out var others))
                        foreach (var g in others)
                        {
                            if (g.Length == 0) return Stop<FrameworkRun>($"a Finish over all a rule gathered touches {Key(j)}{Chain(f, k)}");
                            if (read.Add(g)) (more, via[g], from[g]) = (true, k, f);
                        }
                    else if (!Keeps(f, k)) foreach (var g in Gather(k)) if (read.Add(g)) (more, via[g], from[g]) = (true, k, f);
            foreach (var f in ran)
            {
                var provided = (Trace.Touches.GetValueOrDefault(f) ?? []).Where(k => Provided(k) is not null).ToHashSet(StringComparer.Ordinal);
                provided.SymmetricExceptWith((now.Touches.GetValueOrDefault(f) ?? []).Where(k => Provided(k) is not null));
                foreach (var k in provided)
                    foreach (var g in touchers.GetValueOrDefault($"gather?\0{Provided(k)}") ?? [])
                        if (read.Add(g)) (more, via[g], from[g]) = (true, $"gather?\0{Provided(k)}", f);
            }
            foreach (var (f, set) in keeps.ToList())
            {
                var scanning = providers.GetValueOrDefault(set) ?? [];
                if (!scanning.Overlaps(read) && !now.Touches.Values.Any(v => v.Any(k => k.StartsWith($"gather+\0{set}\0", StringComparison.Ordinal))) && Sites(Trace, f, Moved).SequenceEqual(Sites(now, f, o => o))) continue;
                keeps.Remove(f);
                unkept.Add(f);
                foreach (var g in scanning) if (read.Add(g)) (more, via[g], from[g]) = (true, $"gather?\0{set}", f);
            }
            var registeredNow = seeded.Concat(now.Touches.Values.SelectMany(v => v).Where(k => k.StartsWith("svc+\0", StringComparison.Ordinal)).Select(k => k[5..])).ToHashSet(StringComparer.Ordinal);
            foreach (var k in registered.Concat(registeredNow).Where(k => registered.Contains(k) != registeredNow.Contains(k)))
                foreach (var g in touchers.GetValueOrDefault($"svc?\0{k}") ?? [])
                {
                    if (g.Length == 0) return Stop<FrameworkRun>($"a Finish over all a rule gathered looks up {Key($"svc?\0{k}")}");
                    if (read.Add(g)) (more, via[g]) = (true, $"svc?\0{k}");
                }
            if (!more) break;
            if (round == 3) return Stop<FrameworkRun>("the files to read again did not settle");
        }
        // A file read again that declares a field a Finish over all a rule gathered reads.
        if (read.FirstOrDefault(p => touchers.ContainsKey($"effile\0{p}")) is { } field) return Stop<FrameworkRun>($"a Finish over all a rule gathered reads a field of {field}");
        // A Finish that lists every framework symbol of a kind reads every declaration of it: the files read again must declare those they
        // did (every file that declares one is read again with them), and no two may differ only in case, whose order would then count.
        static bool Fw(string k) => k.StartsWith("fw\0", StringComparison.Ordinal);
        var declaredBefore = Trace.Touches.Where(t => read.Contains(t.Key)).SelectMany(t => t.Value).Where(Fw).ToHashSet(StringComparer.Ordinal);
        var declaredNow = now.Touches.Values.SelectMany(v => v).Where(Fw).ToHashSet(StringComparer.Ordinal);
        foreach (var kind in declaredBefore.Concat(declaredNow).Select(k => k.Split('#')[1]).Distinct().Where(k => touchers.ContainsKey($"fwkind\0{k}")))
        {
            var prefix = $"fw\0fw#{kind}#";
            if (!declaredBefore.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).ToHashSet().SetEquals(declaredNow.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)))
                || touchers.Keys.Concat(declaredNow).Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).Distinct().GroupBy(k => k.ToLowerInvariant()).Any(g => g.Count() > 1))
                return Stop<FrameworkRun>($"a Finish lists every framework symbol of a kind the edit declares or drops ({kind})");
        }
        // A rule that gathers across files gathers from each file read alone what it gathered before, and nothing when a declaration changed
        // (its symbols may mean other things); a part of what it gathers that relates nothing in the whole run, nor in the file, is not compared.
        var owners = template.Where(Gathers).SelectMany(x => x is IGathers g ? g.Parts.Select(_ => x.Id) : [x.Id]).ToList();
        foreach (var path in scope.Probed)
        {
            var (tree, project) = scope.Files.TryGetValue(path, out var file) ? file : (null, Files[path].Project);
            if (Dumps(project, tree is null ? [] : [tree], index, rules()) is not { } after) return Stop<FrameworkRun>($"a rule failed on {path}");
            var was = scope.Before[path];
            var empty = scope.Declarations ? Dumps(project, [], index, rules()) : null;
            for (var i = 0; i < after.Length; i++)
            {
                if (!Live[i] && !was[i].Live && !after[i].Live) continue;
                if (after[i].Dump != was[i].Dump || empty is { } e && after[i].Dump != e[i].Dump) return Stop<FrameworkRun>($"a rule that gathers across files gathers from {path} what it did not (rule {owners[i]})");
            }
        }
        var merged = new FrameworkTrace(index);
        merged.Symbols.AddRange(Trace.Symbols.Where(s => s.From.File is null || !read.Contains(s.From.File)).Select(s => (s.Fact, From: Moved(s.From))).Concat(now.Symbols).OrderBy(s => s.From.Order, FrameworkTrace.InOrder));
        merged.Relationships.AddRange(Trace.Relationships.Where(r => r.From.File is null || !read.Contains(r.From.File) || keeps.ContainsKey(r.From.File) && Matched(r.Fact, r.From)).Select(r => (r.Fact, From: Moved(r.From))).Concat(now.Relationships).OrderBy(r => r.From.Order, FrameworkTrace.InOrder));
        foreach (var (file, keys) in Trace.Touches) if (!read.Contains(file)) merged.Touches[file] = keys;
        foreach (var (file, keys) in now.Touches) merged.Touches[file] = keys;
        foreach (var (k, r) in now.Rules.Concat(Trace.Rules)) (merged.Rules.TryGetValue(k, out var by) ? by : merged.Rules[k] = []).UnionWith(r);
        // Each file read again that the edit did not name, with the key that brought it in, for the debug log (#1263); a key that brought in
        // more than three is one line with the count and the first three, so a widely read key does not log a line per file (#1292).
        string Through(string key) => (key.StartsWith("fw+\0", StringComparison.Ordinal) ? "fw?" + key[3..] : key).Replace((char)0, (char)32);
        foreach (var byKey in read.Where(g => !scope.Read.Contains(g) && via.ContainsKey(g)).Order(StringComparer.Ordinal).GroupBy(g => via[g]).OrderBy(k => k.First(), StringComparer.Ordinal))
        {
            var files = byKey.ToList();
            if (files.Count <= 3) foreach (var g in files) Bound.Enqueue($"{g} read again through {Through(byKey.Key)}");
            else Bound.Enqueue($"{files.Count} files read again through {Through(byKey.Key)}, first {string.Join(", ", files.Take(3))}");
        }
        bound = readTrees.Count;
        var facts = new AnalyzeResult();
        facts.Symbols.AddRange(merged.Symbols.Select(s => s.Fact));
        facts.Relationships.AddRange(merged.Relationships.Select(r => r.Fact));
        return new(facts, merged, scope.Files, scope.Projects, scope.Shared, Live);

        // A kept fact's place, when a file added or removed moved its file in its project: the place of its file ([0, project, rule, place, ...]
        // for an Extract, [1, rule, 0, project, rule, place, ...] for a Finish entry made in one).
        FrameworkTrace.Origin Moved(FrameworkTrace.Origin o)
        {
            if (places is null || o.File is null) return o;
            var (p, at) = o.Order[0] == 0 ? (o.Order[1], 3) : o.Order.Length > 5 && o.Order[2] == 0 ? (o.Order[3], 5) : (-1, -1);
            if (at < 0 || o.Order[at] < 0 || !places[p].TryGetValue(o.File, out var place)) return o;
            var order = (int[])o.Order.Clone();
            order[at] = place;
            return o with { Order = order };
        }

        // Which condition, if any, makes the files read again run the whole stage: the first file that meets it and the key that brought it in.
        string? Reach()
        {
            // A removed file is read as an empty one.
            // An edited Razor file is read again only when its edit kept its generated C# outside method bodies (#1240); one the edit did not
            // touch keeps its tree and generated C# (#1198), so a key, or a name it writes, brings it in like any other file (#1270).
            var hit = read.FirstOrDefault(p => scope.Files.ContainsKey(p) ? Razor.IsRazor(p) && scope.Changed.Contains(p) && !scope.Markup.Contains(p) || scope.Shared.Contains(p) : !Files.ContainsKey(p));
            if (hit is null && read.Count * 2 <= scope.Files.Count) return null;
            // More than half: the key that brought in the most files.
            var key = hit is null ? via.Values.GroupBy(k => k).MaxBy(g => g.Count())?.Key : via.GetValueOrDefault(hit);
            var first = hit ?? via.FirstOrDefault(v => v.Value == key).Key ?? read.First();
            var condition = hit is null ? $"more than half the files ({read.Count} of {scope.Files.Count})" : !scope.Files.ContainsKey(hit) ? "a file outside the stage"
                : Razor.IsRazor(hit) ? "a Razor file" : "a file in several projects";
            // A Razor file a key brought in names the chain from the edited declaration to that key (#1270).
            var chain = hit is not null && key is not null && Razor.IsRazor(hit) && from.TryGetValue(hit, out var origin) ? Chain(origin, key) : "";
            return $"an edit reaches {condition}, first {first}" + (key is null ? "" : $", through {Key(key)}") + chain;
        }

        // Every rule reads the files read again, in a whole run's order; a rule that gathers across files keeps its Finish from the last run.
        FrameworkTrace? Rerun(HashSet<string> read, List<string> seeded)
        {
            var trace = new FrameworkTrace(index);
            var registry = new ServiceRegistry { Trace = trace };
            registry.Services.UnionWith(seeded);
            var dispatches = new DispatchRegistry { Trace = trace };
            var declared = new HashSet<string>(StringComparer.Ordinal);
            var extractors = rules();
            for (var p = 0; p < projects.Count; p++)
            {
                var project = projects[p];
                var trees = project.Trees.Where(t => index.PathOf(t) is { } path && read.Contains(path)).Distinct().ToList();
                if (trees.Count == 0) continue;
                var places = new Dictionary<SyntaxTree, int>();
                for (var i = 0; i < project.Trees.Count; i++) places.TryAdd(project.Trees[i], i);
                Parallel.ForEach(trees.Where(readTrees.Add).ToList(), tree =>
                {
                    if (pressed()) return;
                    var model = project.Compilation.GetSemanticModel(tree, ignoreAccessibility: true);
                    bind(model);
                    models[tree] = model;
                });
                for (var r = 0; r < extractors.Count; r++)
                {
                    trace.Extracting(p, r, places);
                    var context = new ExtractionContext(project.Compilation, new ProjectFacts(project.Name, project.ProjectPath, project.Directory), trees, index, trace.Symbol, trace.Relationship, declared, registry, dispatches) { Models = models, Trace = trace };
                    try { extractors[r].Extract(context); }
                    catch (Exception) { Why = $"{extractors[r].Id} failed"; return null; }
                }
            }
            for (var r = 0; r < extractors.Count; r++)
            {
                if (gathering.Contains(r)) continue;
                trace.Finishing(r);
                try { extractors[r].Finish(); }
                catch (Exception) { Why = $"{extractors[r].Id} failed to finish"; return null; }
            }
            if (!trace.Touches.ContainsKey("") && !trace.Symbols.Any(s => s.From.File is null) && !trace.Relationships.Any(r => r.From.File is null)) return trace;
            Why = "a rule emitted outside any file";
            return null;
        }
    }

    private static readonly IEqualityComparer<List<string?>> PathsEqual = EqualityComparer<List<string?>>.Create((a, b) => a!.SequenceEqual(b!), a => a.Count);

    /// <summary>Why the last <see cref="Plan"/> or <see cref="Run"/> gave up, for the debug log.</summary>
    public string? Why { get; private set; }

    // The rule a fact came from: the place of its Extract ([0, project, rule, ...]) or its Finish ([1, rule, ...]) in a run.
    private static int RuleOf(FrameworkTrace.Origin from) => from.Order[0] == 0 ? from.Order[2] : from.Order[1];

    private T? Stop<T>(string why) where T : class
    {
        Why = why;
        return null;
    }

    /// <summary>
    /// Whether two trees differ only inside the bodies of methods, operators and accessors, which no other file binds against and no rule
    /// reads from another file. Constructor bodies (a rule reads the field values they assign), initializers and expression-bodied
    /// properties (rules read them from other files) and every directive count.
    /// </summary>
    public static bool SameSurface(SyntaxTree a, SyntaxTree b) =>
        Directives(a).SequenceEqual(Directives(b))
        && SyntaxFactory.AreEquivalent(Bodiless.Strip(a.GetRoot()), Bodiless.Strip(b.GetRoot()), topLevel: false);

    private static IEnumerable<string> Directives(SyntaxTree tree) => tree.GetRoot().DescendantTrivia().Where(t => t.IsDirective).Select(t => t.ToString());

    internal static bool IsBody(SyntaxNode node) =>
        node is BlockSyntax or ArrowExpressionClauseSyntax && node.Parent is MethodDeclarationSyntax or OperatorDeclarationSyntax or ConversionOperatorDeclarationSyntax or DestructorDeclarationSyntax or AccessorDeclarationSyntax;

    private sealed class Bodiless : CSharpSyntaxRewriter
    {
        private static readonly Bodiless Instance = new();
        public static SyntaxNode Strip(SyntaxNode root) => Instance.Visit(root)!;
        public override SyntaxNode? Visit(SyntaxNode? node) => node is not null && IsBody(node) ? null : base.Visit(node);
    }

    /// <summary>The parts of what every rule that gathers across files holds (<see cref="IGathers"/>; a rule that says nothing is one live part), in rule order.</summary>
    internal static IEnumerable<(bool Live, object State)> Parts(IEnumerable<IExtractor> rules) =>
        rules.Where(Gathers).SelectMany(x => x is IGathers g ? g.Parts : [(true, (object)x)]);

    /// <summary>
    /// Each part of what the rules that gather across files hold after reading these trees of a project alone, with every file but no
    /// span, so a body edit that shifts what follows it compares the same (#1223); null when a rule failed. A Finish fact that cites a
    /// span cites its file, and one that cites a file read again runs the whole stage (<see cref="Plan"/>).
    /// </summary>
    internal static (string Dump, bool Live)[]? Dumps(LoadedProject p, IReadOnlyList<SyntaxTree> trees, DeclarationIndex index, List<IExtractor> fresh)
    {
        var context = new ExtractionContext(p.Compilation, new ProjectFacts(p.Name, p.ProjectPath, p.Directory), trees, index, _ => { }, _ => { }, new HashSet<string>(StringComparer.Ordinal), new ServiceRegistry(), new DispatchRegistry());
        try { foreach (var x in fresh) x.Extract(context); }
        catch (Exception) { return null; }
        return Parts(fresh).Select(part => { var text = new StringBuilder(); Write(text, part.State, new HashSet<object>(ReferenceEqualityComparer.Instance), 0); return (text.ToString(), part.Live); }).ToArray();
    }

    // Writes a rule's state: symbols by name and file, syntax by file and text, and the compilations, models, contexts and registries it holds left out.
    private static void Write(StringBuilder text, object? value, HashSet<object> seen, int depth)
    {
        switch (value)
        {
            case null: text.Append("null;"); return;
            case string or Enum or decimal: text.Append(value).Append(';'); return;
            case var primitive when primitive.GetType().IsPrimitive: text.Append(primitive).Append(';'); return;
            case ISymbol symbol: text.Append(symbol.Kind).Append(' ').Append(symbol.ToDisplayString()).Append(symbol.Locations.FirstOrDefault() is { IsInSource: true } l ? $" {l.SourceTree!.FilePath}" : "").Append(';'); return;
            case SyntaxNode node: text.Append(node.Kind()).Append(' ').Append(node.SyntaxTree.FilePath).Append(' ').Append(node).Append(';'); return;
            case System.Text.Json.Nodes.JsonNode json: text.Append(json.ToJsonString()).Append(';'); return;
            case ExtractionContext or SemanticModel or Compilation or SyntaxTree or Delegate or Type or ServiceRegistry or DispatchRegistry or FrameworkTrace: text.Append("-;"); return;
        }
        var type = value.GetType();
        if (depth > 12 || (!type.IsValueType && !seen.Add(value))) { text.Append("^;"); return; }
        if (value is System.Collections.IEnumerable items)
        {
            text.Append('[');
            foreach (var item in items) Write(text, item, seen, depth + 1);
            text.Append(']');
            return;
        }
        text.Append(type.Name).Append('{');
        for (var t = type; t is not null && t != typeof(object); t = t.BaseType)
            foreach (var f in t.GetFields(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.DeclaredOnly))
                Write(text, f.GetValue(value), seen, depth + 1);
        text.Append('}');
    }
}

/// <summary>
/// What a file declares and names, to follow an edit to the files that bind against what it changed (#1196). A file binds a declaration
/// through its name: a member through its own name or a value whose type some member declares by name, a type through its name or a
/// derived type's. So an edit reaches the files that write the name of a type whose declaration changed (strong), of a type whose
/// ordinary members changed (weak), or of such a member; a derived type changes as its base does, and a member whose declaration (outside
/// method bodies) writes a strongly changed type or a changed member is changed and weakens its type. Rules read a type's members and
/// its bases', never its members' types' members.
/// </summary>
internal static class Surfaces
{
    internal sealed record Shape(HashSet<string> Names, List<(string Name, HashSet<string> Header)> Types, List<(string? Name, string Type, HashSet<string> Surface, bool Pattern)> Members);

    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<SyntaxTree, Shape> Shapes = new();

    public static Shape Of(SyntaxTree tree) => Shapes.GetValue(tree, Read);

    // Members the language binds without the reading file writing their names (foreach, await, using, a query, a collection initializer or expression, a deconstruction, an index, an interpolated string).
    private static readonly HashSet<string> Patterns = new(StringComparer.Ordinal)
    {
        "GetEnumerator", "GetAsyncEnumerator", "MoveNext", "MoveNextAsync", "Current", "Dispose", "DisposeAsync", "GetAwaiter", "GetResult", "IsCompleted", "OnCompleted", "UnsafeOnCompleted",
        "Add", "Deconstruct", "Slice", "Length", "Count", "Item", "GetPinnableReference", "Select", "SelectMany", "Where", "OrderBy", "OrderByDescending", "ThenBy", "ThenByDescending",
        "GroupBy", "Join", "GroupJoin", "Cast", "AppendLiteral", "AppendFormatted", "Invoke", "Create", "Main", "Equals", "GetHashCode",
    };

    // Contextual keywords whose meaning a declaration of the name changes.
    private static readonly HashSet<string> Contextual = new(StringComparer.Ordinal) { "var", "dynamic", "nameof", "value", "field", "unmanaged", "notnull", "record", "_" };

    private static Shape Read(SyntaxTree tree)
    {
        var root = tree.GetRoot();
        var names = root.DescendantTokens().Where(k => k.IsKind(SyntaxKind.IdentifierToken)).Select(k => k.ValueText).ToHashSet(StringComparer.Ordinal);
        var types = new List<(string, HashSet<string>)>();
        var members = new List<(string?, string, HashSet<string>, bool)>();
        foreach (var type in TypesOf(root))
        {
            var name = NameOf(type);
            types.Add((name, Identifiers(HeaderOf(type), name)));
            foreach (var member in MembersOf(type))
                foreach (var m in MemberNames(member)) members.Add((m, name, Identifiers(SurfaceOf(member), m), ByPattern(member, m)));
        }
        return new(names, types, members);
    }

    private static IEnumerable<SyntaxNode> TypesOf(SyntaxNode root) =>
        root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax or TypeDeclarationSyntax).Where(n => n is BaseTypeDeclarationSyntax or DelegateDeclarationSyntax);

    private static string NameOf(SyntaxNode type) => type is BaseTypeDeclarationSyntax t ? t.Identifier.ValueText : ((DelegateDeclarationSyntax)type).Identifier.ValueText;

    private static IEnumerable<SyntaxToken> HeaderOf(SyntaxNode type) => type.DescendantTokens(n => n == type || n is not MemberDeclarationSyntax);

    private static IEnumerable<MemberDeclarationSyntax> MembersOf(SyntaxNode type) => (type switch
    {
        TypeDeclarationSyntax t => t.Members,
        EnumDeclarationSyntax e => e.Members.Cast<MemberDeclarationSyntax>(),
        _ => [],
    }).Where(m => m is not (BaseTypeDeclarationSyntax or DelegateDeclarationSyntax));

    /// <summary>An ordinary member's names; null for a constructor, destructor, operator, conversion or indexer, which the type's values bind without a name.</summary>
    private static IEnumerable<string?> MemberNames(MemberDeclarationSyntax member) => member switch
    {
        MethodDeclarationSyntax m => [m.Identifier.ValueText],
        PropertyDeclarationSyntax p => [p.Identifier.ValueText],
        EventDeclarationSyntax e => [e.Identifier.ValueText],
        BaseFieldDeclarationSyntax f => f.Declaration.Variables.Select(v => (string?)v.Identifier.ValueText),
        EnumMemberDeclarationSyntax e => [e.Identifier.ValueText],
        _ => [null],
    };

    private static IEnumerable<SyntaxToken> SurfaceOf(MemberDeclarationSyntax member) => member.DescendantTokens(n => !FrameworkRun.IsBody(n));

    private static HashSet<string> Identifiers(IEnumerable<SyntaxToken> tokens, string? own) =>
        tokens.Where(k => k.IsKind(SyntaxKind.IdentifierToken) && k.ValueText != own).Select(k => k.ValueText).ToHashSet(StringComparer.Ordinal);

    private static string Text(IEnumerable<SyntaxToken> tokens) => string.Join(' ', tokens.Select(t => t.Text));

    // `[Route]` writes RouteAttribute.
    private static void AddType(HashSet<string> set, string name)
    {
        set.Add(name);
        if (name.Length > "Attribute".Length && name.EndsWith("Attribute", StringComparison.Ordinal)) set.Add(name[..^"Attribute".Length]);
    }

    /// <summary>
    /// What an edit changed outside method bodies: false when nothing; true, adding to <paramref name="types"/> the types whose declaration
    /// changed (one added or removed, its attributes, modifiers, parameters, bases or constraints, a constructor, operator, conversion or
    /// indexer, every type of a file whose usings changed), to <paramref name="holders"/> those whose ordinary members changed and to
    /// <paramref name="members"/> those members; null when it reaches files that need not write a name (a global using, an assembly
    /// attribute, a member the language binds by pattern, a declaration named as a contextual keyword).
    /// </summary>
    public static bool? Edit(SyntaxTree before, SyntaxTree after, HashSet<string> types, HashSet<string> holders, HashSet<string> members)
    {
        if (FrameworkRun.SameSurface(before, after)) return false;
        CompilationUnitSyntax a = (CompilationUnitSyntax)before.GetRoot(), b = (CompilationUnitSyntax)after.GetRoot();
        if (a.AttributeLists.ToString() != b.AttributeLists.ToString() || Usings(a, global: true) != Usings(b, global: true)) return null;
        var usings = Usings(a, global: false) != Usings(b, global: false);
        Dictionary<string, (string Name, string Header, List<string> Members, List<string> Extensions)> was = Declared(a), now = Declared(b);
        foreach (var key in was.Keys.Union(now.Keys))
        {
            if (usings || !was.TryGetValue(key, out var x) || !now.TryGetValue(key, out var y) || x.Header != y.Header)
            {
                var type = was.TryGetValue(key, out var w) ? w : now[key];
                AddType(types, type.Name);
                // A type added or removed adds or drops its extension methods, which a file calls without writing the type's name.
                if (!(was.ContainsKey(key) && now.ContainsKey(key)))
                    foreach (var e in type.Extensions)
                        if (Patterns.Contains(e)) return null;
                        else members.Add(e);
                continue;
            }
            foreach (var m in Except(x.Members, y.Members).Concat(Except(y.Members, x.Members)))
            {
                var name = m[..m.IndexOf('\0')];
                if (name.Length == 0) AddType(types, x.Name);
                else if (Patterns.Contains(name)) return null;
                else { members.Add(name); AddType(holders, x.Name); }
            }
        }
        // Top-level statements declare the Program class.
        if (a.Members.Any(m => m is GlobalStatementSyntax) != b.Members.Any(m => m is GlobalStatementSyntax)) types.Add("Program");
        foreach (var ns in Namespaces(a).Except(Namespaces(b)).Concat(Namespaces(b).Except(Namespaces(a)))) foreach (var part in ns.Split('.')) types.Add(part);
        return types.Concat(holders).Concat(members).Any(Contextual.Contains) ? null : true;

        static string Usings(CompilationUnitSyntax root, bool global) => string.Join('\n',
            root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax).Where(n => n is UsingDirectiveSyntax u ? u.GlobalKeyword.IsKind(SyntaxKind.GlobalKeyword) == global : n is ExternAliasDirectiveSyntax && !global));
    }

    private static IEnumerable<string> Namespaces(CompilationUnitSyntax root) => root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax).OfType<BaseNamespaceDeclarationSyntax>()
        .Select(n => string.Join('.', n.AncestorsAndSelf().OfType<BaseNamespaceDeclarationSyntax>().Reverse().Select(x => x.Name.ToString())));

    /// <summary>
    /// What a file added or removed changes (#1196): <see cref="Edit"/> against the file with only its namespaces and usings, and each
    /// namespace name that no other file of its project (<paramref name="others"/>) declares or encloses.
    /// </summary>
    public static bool? Added(SyntaxTree tree, IEnumerable<SyntaxTree> others, HashSet<string> types, HashSet<string> holders, HashSet<string> members)
    {
        var root = (CompilationUnitSyntax)tree.GetRoot();
        var stub = root.RemoveNodes(root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax)
            .Where(n => n is MemberDeclarationSyntax and not BaseNamespaceDeclarationSyntax or AttributeListSyntax || n is UsingDirectiveSyntax u && u.GlobalKeyword.IsKind(SyntaxKind.GlobalKeyword)), SyntaxRemoveOptions.KeepNoTrivia)!;
        var edit = Edit(CSharpSyntaxTree.Create(stub, (CSharpParseOptions)tree.Options), tree, types, holders, members);
        if (edit is null) return null;
        var known = others.SelectMany(t => Namespaces((CompilationUnitSyntax)t.GetRoot())).SelectMany(Prefixes).ToHashSet(StringComparer.Ordinal);
        var fresh = Namespaces(root).SelectMany(Prefixes).Where(p => !known.Contains(p)).Select(p => p[(p.LastIndexOf('.') + 1)..]).ToList();
        types.UnionWith(fresh);
        return fresh.Any(Contextual.Contains) ? null : edit == true || fresh.Count > 0;

        static IEnumerable<string> Prefixes(string ns) => ns.Split('.').Select((_, i) => string.Join('.', ns.Split('.').Take(i + 1)));
    }

    private static Dictionary<string, (string Name, string Header, List<string> Members, List<string> Extensions)> Declared(CompilationUnitSyntax root)
    {
        var declared = new Dictionary<string, (string Name, string Header, List<string> Members, List<string> Extensions)>(StringComparer.Ordinal);
        foreach (var type in TypesOf(root))
        {
            var key = string.Join('.', type.AncestorsAndSelf().Reverse().Select(n => n switch
            {
                BaseNamespaceDeclarationSyntax ns => ns.Name.ToString(),
                TypeDeclarationSyntax t => $"{t.Identifier.ValueText}`{t.TypeParameterList?.Parameters.Count ?? 0}",
                BaseTypeDeclarationSyntax t => t.Identifier.ValueText,
                DelegateDeclarationSyntax d => $"{d.Identifier.ValueText}`{d.TypeParameterList?.Parameters.Count ?? 0}",
                _ => null,
            }).OfType<string>());
            var members = MembersOf(type).SelectMany(m => MemberNames(m).Select(n => $"{n}\0{Text(SurfaceOf(m))}")).ToList();
            var extensions = MembersOf(type).OfType<MethodDeclarationSyntax>().Where(m => m.ParameterList.Parameters.FirstOrDefault()?.Modifiers.Any(SyntaxKind.ThisKeyword) == true).Select(m => m.Identifier.ValueText).ToList();
            // The parts of a partial type in one file are one declaration.
            declared[key] = declared.TryGetValue(key, out var part) ? (part.Name, $"{part.Header}|{Text(HeaderOf(type))}", [.. part.Members, .. members], [.. part.Extensions, .. extensions]) : (NameOf(type), Text(HeaderOf(type)), members, extensions);
        }
        return declared;
    }

    private static IEnumerable<string> Except(List<string> a, List<string> b)
    {
        var left = b.GroupBy(x => x, StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
        foreach (var x in a)
            if (left.TryGetValue(x, out var n) && n > 0) left[x] = n - 1;
            else yield return x;
    }

    /// <summary>Each name, with the type headers and the members (outside bodies) that write it, across <paramref name="files"/>.</summary>
    public static ILookup<string, (SyntaxTree Tree, string Type, string? Member, bool Header, bool Pattern)> Writers(IEnumerable<SyntaxTree> files) =>
        files.SelectMany(t => Of(t) is var shape ? shape.Types.SelectMany(x => x.Header.Select(n => (n, (t, x.Name, (string?)null, true, false))))
            .Concat(shape.Members.SelectMany(m => m.Surface.Select(n => (n, (t, m.Type, m.Name, false, m.Pattern))))) : []).ToLookup(x => x.Item1, x => x.Item2, StringComparer.Ordinal);

    /// <summary>
    /// The names through which a file binds what declares <paramref name="seeds"/>, whatever an edit to it changes (#1261): <see cref="Close"/>
    /// with every seed strongly changed, over the declarations <paramref name="sees"/> lets see it, except that a member bound without its
    /// name (a constructor, operator, conversion or indexer, or a member the language binds by pattern) that writes one changes its type
    /// strongly, as an edit to such a member does. A file that writes none of them binds nothing the seeds' declarations hold. Null once
    /// they pass <paramref name="limit"/> names, so a walk that floods the solution stops there (#1268). The held names (a type a member that
    /// writes one is declared in, and a type whose header writes such a type) go to <paramref name="held"/> too, and each member that writes a
    /// strongly reached name to <paramref name="via"/> as `Type.Member` (#1290); a method named as a property the language binds by pattern
    /// (`Count`) is bound by its name. <paramref name="sees"/> is asked only of a declaration that
    /// reaches a name, so a member that merely writes a held name is no binder.
    /// </summary>
    public static HashSet<string>? Reach(IEnumerable<string> seeds, ILookup<string, (SyntaxTree Tree, string Type, string? Member, bool Header, bool Pattern)> writers, Func<SyntaxTree, bool> sees, int limit, HashSet<string>? held = null, Dictionary<string, string>? via = null)
    {
        HashSet<string> strong = new(StringComparer.Ordinal), holders = new(StringComparer.Ordinal);
        var queue = new Queue<(string Name, bool Strong)>();
        // A held name that turns strong leaves holders, so the two count each name once.
        void Strong(string name) { foreach (var n in Both(name)) if (strong.Add(n)) { holders.Remove(n); queue.Enqueue((n, true)); } }
        void Hold(string name) { foreach (var n in Both(name)) if (!strong.Contains(n) && holders.Add(n)) queue.Enqueue((n, false)); }
        foreach (var seed in seeds) Strong(seed);
        while (queue.TryDequeue(out var next))
            foreach (var w in writers[next.Name])
            {
                if (!next.Strong && !w.Header || !sees(w.Tree)) continue;
                else if (!next.Strong) Hold(w.Type);
                else if (w.Header || w.Pattern) Strong(w.Type);
                else { Strong(w.Member!); Hold(w.Type); via?.TryAdd(w.Member!, $"{w.Type}.{w.Member}"); }
                if (strong.Count + holders.Count > limit) return null;
            }
        if (strong.Count + holders.Count > limit) return null;
        held?.UnionWith(holders);
        strong.UnionWith(holders);
        return strong;

        static IEnumerable<string> Both(string name) => name.Length > "Attribute".Length && name.EndsWith("Attribute", StringComparison.Ordinal) ? [name, name[..^"Attribute".Length]] : [name];
    }

    /// <summary>
    /// Whether a file binds a member without writing its name (#1290): a constructor, operator, conversion or indexer, or a member the language
    /// binds by pattern; a method named as a property the language binds (`Count`, `Length`, `Current`, `IsCompleted`) is not.
    /// </summary>
    public static bool BoundWithoutName(MemberDeclarationSyntax member) => MemberNames(member).Any(n => ByPattern(member, n));

    private static bool ByPattern(MemberDeclarationSyntax member, string? n) => n is null || Patterns.Contains(n)
        && !(member is MethodDeclarationSyntax && n is "Count" or "Length" or "Current" or "IsCompleted");

    /// <summary>An ordinary member's names, none for a constructor, operator, conversion or indexer (#1290).</summary>
    public static IEnumerable<string> NamesOf(MemberDeclarationSyntax member) => MemberNames(member).OfType<string>();

    /// <summary>Whether a name is a contextual keyword, whose meaning a declaration of it changes without the reading file naming it.</summary>
    public static bool IsContextual(string name) => Contextual.Contains(name);

    /// <summary>Follows changed declarations through every file's declarations, to a fixed point (see the class summary).</summary>
    public static void Close(IReadOnlyList<Shape> files, HashSet<string> types, HashSet<string> holders, HashSet<string> members)
    {
        for (var grew = true; grew;)
        {
            grew = false;
            foreach (var f in files)
            {
                foreach (var (name, header) in f.Types)
                {
                    if (types.Contains(name)) continue;
                    if (header.Overlaps(types) || header.Overlaps(members)) { AddType(types, name); grew = true; }
                    else if (!holders.Contains(name) && header.Overlaps(holders)) { AddType(holders, name); grew = true; }
                }
                foreach (var (name, type, surface, _) in f.Members)
                    if (surface.Overlaps(types) || surface.Overlaps(members))
                    {
                        if (name is not null && members.Add(name)) grew = true;
                        if (!types.Contains(type) && !holders.Contains(type)) { AddType(holders, type); grew = true; }
                    }
            }
        }
    }
}
