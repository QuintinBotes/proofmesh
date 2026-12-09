using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Diagnostics;
using System.Net.Sockets;
using Microsoft.CodeAnalysis;
using Proofmesh.Adapter.CSharp;
using CapturedWorkspace = Proofmesh.Adapter.CSharp.CapturedWorkspace;

// Proofmesh C# adapter, protocol 0.2: JSON-RPC over stdio, one object per line. Reads only the captured workspace and reference assemblies on disk.
var json = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
// Replies go to stdout, or to the connection a warm process is serving (#1164).
var stdout = Console.OpenStandardOutput();
var sendLock = new object();
// A warm process keeps parsed trees, reference assemblies and compilations between the indexes of one repository; a cold one keeps nothing.
var warm = args is ["--serve", _] ? new WarmCache() : null;
void Send(object message) { var bytes = JsonSerializer.SerializeToUtf8Bytes(message, json); lock (sendLock) { stdout.Write(bytes); stdout.WriteByte((byte)'\n'); stdout.Flush(); } }

// The core times out an adapter that stays silent. One step, such as binding a large project on a loaded machine, can take
// longer than that window, so while a request runs a heartbeat thread repeats the latest progress every ten seconds. Its own
// thread, not the pool, so workers blocked on a lock cannot hold it back (#922). A crashed or wholly hung process stops writing and is still caught.
var current = new WorkState();
void Progress(string message) => current.Message = message;
string? initStage = null;
long lastInitReport = 0;
void InitializeProgress(string stage, int done, int total)
{
    var changed = initStage != stage;
    initStage = stage;
    if (!changed && done != total && Stopwatch.GetElapsedTime(lastInitReport) < TimeSpan.FromSeconds(1)) return;
    lastInitReport = Stopwatch.GetTimestamp();
    Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = "initializing", initialize = new { stage, done, total } } });
}
Heartbeat.Start(TimeSpan.FromSeconds(10), () =>
{
    // A warm process outlives a connection that closed mid-request: its heartbeat must too (#1164).
    try { if (current.Busy) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"working: {current.Message}" } }); }
    catch (Exception) when (warm is not null) { }
});

const string AdapterVersion = "0.1.67";
CapturedWorkspace? workspace = null;
string mode = "no_execution";
var extensionPaths = new List<string>();
JsonNode? conventions = null, clients = null;
var index = new DeclarationIndex();
var treeByPath = new Dictionary<string, SyntaxTree>();
var projectOf = new Dictionary<SyntaxTree, LoadedProject>();
// The trees a warm process read the declarations of again in this index, after a first that read them all (#1253).
var readAgain = new HashSet<SyntaxTree>();
List<LoadedProject>? projects = null;
var pendingProjectFacts = new AnalyzeResult();
var loadDiagnostics = new List<Proofmesh.Adapter.CSharp.Diagnostic>();
var extensionFacts = new AnalyzeResult();
// Every package and reference pack the analysis read, listed in the manifest so the core hashes them into snapshot identity (A2).
var externalInputs = new SortedSet<string>(StringComparer.Ordinal);
string? roslynVersion = typeof(Compilation).Assembly.GetName().Version?.ToString();

async Task EnsureLoadedAsync()
{
    if (projects is not null) return;
    InitializeProgress("loading", 0, workspace!.SourceFiles.Count);
    var loaded = 0;
    void TreeLoaded() => InitializeProgress("loading", ++loaded, workspace.SourceFiles.Count);
    projects = mode == "trusted_build"
        ? await TrustedLoader.LoadAsync(workspace, index, treeByPath, loadDiagnostics, Progress, TreeLoaded)
        : NoExecutionLoader.Load(workspace, index, treeByPath, loadDiagnostics, Progress, externalInputs, TreeLoaded, warm);
    warm?.End();
    // A warm process reads again only the files an edit reaches and keeps the rest of its last framework stage (#1196). What they are is
    // worked out here, while the index still holds the declarations of the changed files as they were.
    List<IExtractor> Rules() => Frameworks.BuiltIn(conventions, clients).ToList();
    var lastRun = mode == "no_execution" && extensionPaths.Count == 0 ? warm?.Framework : null;
    var scope = lastRun?.Plan(projects, index, Rules);
    InitializeProgress("declarations", 0, treeByPath.Count);
    // A linked tree may appear in several compilations. Keep the first owner, as in the analysis response.
    foreach (var p in projects) foreach (var tree in p.Trees) projectOf.TryAdd(tree, p);
    // A warm process reads the declarations of only the trees it has not read (#1194).
    var kept = warm is null ? 0 : index.Keep(projectOf.Keys.Concat(treeByPath.Values).ToHashSet(), t => projectOf[t].Compilation.GetSemanticModel(t, ignoreAccessibility: true));
    var done = 0;
    readAgain.Clear();
    foreach (var (tree, p) in projectOf)
    {
        if (!index.Indexed(tree))
        {
            if (kept > 0) readAgain.Add(tree);
            Progress($"indexing declarations in {p.Name}");
            if (p.Static?.IsTest == true) index.MarkTestProject(tree);
            index.IndexDeclarations(p.Compilation.GetSemanticModel(tree, ignoreAccessibility: true), tree);
        }
        InitializeProgress("declarations", ++done, treeByPath.Count);
    }
    if (warm is not null) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"declarations read in {projectOf.Count - kept} of {projectOf.Count} files" } });
    if (index.FullRead is { } why && warm is not null) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"declarations read in all files: {why}" } });
    Extractor.ProjectFacts(projects, workspace!, index, pendingProjectFacts);
    InitializeProgress("framework", 0, 1);
    // A type split across files, whose declarations were all read again, runs the whole stage.
    if (scope is not null && kept > 0 && lastRun!.Run(scope, projects, index, Rules, Bind, Pressed, out var boundFiles) is { } run)
    {
        extensionFacts.Symbols.AddRange(run.Facts.Symbols); extensionFacts.Relationships.AddRange(run.Facts.Relationships);
        warm!.Framework = run;
        FrameworkBound(boundFiles);
        InitializeProgress("framework", 1, 1);
        return;
    }
    if (lastRun?.Why is { } stopped && warm is not null) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"framework bound in all files: {stopped}" } });
    var diagnosticsBefore = loadDiagnostics.Count;
    var extractors = Frameworks.BuiltIn(conventions, clients).Concat(ExtensionLoader.Load(extensionPaths, loadDiagnostics)).ToList();
    var declared = new HashSet<string>(StringComparer.Ordinal);
    // A warm process records where each fact came from, so its next index can read again only the files an edit reaches (#1196).
    var trace = warm is not null && mode == "no_execution" && extensionPaths.Count == 0 ? new FrameworkTrace(index) : null;
    var registry = new ServiceRegistry { Trace = trace };
    var dispatches = new DispatchRegistry { Trace = trace };
    // Each tree is bound once, then read by every rule.
    var frameworkTotal = projects.Sum(p => p.Trees.Count) * (extractors.Count + 1) + extractors.Count;
    var frameworkDone = 0;
    InitializeProgress("framework", frameworkDone, frameworkTotal);
    void AddSymbol(FactSymbol s) { extensionFacts.Symbols.Add(s); trace?.Symbol(s); }
    void AddRelationship(FactRelationship r) { extensionFacts.Relationships.Add(r); trace?.Relationship(r); }
    for (var pi = 0; pi < projects.Count; pi++)
    {
        var p = projects[pi];
        var places = new Dictionary<SyntaxTree, int>();
        if (trace is not null) for (var i = 0; i < p.Trees.Count; i++) places.TryAdd(p.Trees[i], i);
        // Every rule reads the same bodies: they share one model per tree, bound up front on every core (#627). Binding answers the same in any order.
        // Under memory pressure (#799) a tree is not bound up front: each rule binds its own model of it and lets it go, one tree at a time.
        var models = new System.Collections.Concurrent.ConcurrentDictionary<SyntaxTree, SemanticModel>();
        Progress($"binding {p.Name}");
        var bound = frameworkDone;
        Parallel.ForEach(p.Trees.Distinct(), tree =>
        {
            if (!Pressed())
            {
                var model = p.Compilation.GetSemanticModel(tree, ignoreAccessibility: true);
                Bind(model);
                models[tree] = model;
            }
            lock (models) InitializeProgress("framework", ++bound, frameworkTotal);
        });
        frameworkDone += p.Trees.Count;
        for (var ri = 0; ri < extractors.Count; ri++)
        {
            var x = extractors[ri];
            Progress($"framework rules {x.Id} in {p.Name}");
            var start = frameworkDone;
            trace?.Extracting(pi, ri, places);
            var context = new ExtractionContext(p.Compilation, new ProjectFacts(p.Name, p.ProjectPath, p.Directory), p.Trees, index, AddSymbol, AddRelationship, declared, registry, dispatches)
            {
                Models = models,
                TreeFinished = done => InitializeProgress("framework", start + done, frameworkTotal),
                Trace = trace,
            };
            try { x.Extract(context); }
            catch (Exception ex) { loadDiagnostics.Add(new Proofmesh.Adapter.CSharp.Diagnostic("error", $"extension {x.Id} failed on {p.Name}: {ex.GetType().Name}: {ex.Message}")); }
            finally { context.TreeFinished = null; }
            frameworkDone += p.Trees.Count;
            InitializeProgress("framework", frameworkDone, frameworkTotal);
        }
        // Rules keep their contexts until Finish: the bound bodies are let go here, so only one project's are held at a time.
        models.Clear();
    }
    // Which parts of what rules gathered across files can relate anything, read before a Finish lets any go.
    var live = trace is null ? [] : FrameworkRun.Parts(extractors).Select(p => p.Live).ToArray();
    for (var ri = 0; ri < extractors.Count; ri++)
    {
        var x = extractors[ri];
        trace?.Finishing(ri);
        try { x.Finish(); }
        catch (Exception ex) { loadDiagnostics.Add(new Proofmesh.Adapter.CSharp.Diagnostic("error", $"extension {x.Id} failed to finish: {ex.GetType().Name}: {ex.Message}")); }
        InitializeProgress("framework", ++frameworkDone, frameworkTotal);
    }
    // A stage a rule failed in is not kept: what the failure left out is not known.
    if (trace is not null) warm!.Framework = loadDiagnostics.Count == diagnosticsBefore ? FrameworkRun.Of(trace, projects, index, live) : null;
    FrameworkBound(projectOf.Count);

    void FrameworkBound(int files)
    {
        // A facade call that registered nothing (#1243): one line each, in a fixed order, and not part of any snapshot.
        var notes = new List<string>();
        while (Proofmesh.Adapter.CSharp.DependencyInjection.Notes.TryDequeue(out var note)) notes.Add(note);
        foreach (var note in notes.Distinct().Order(StringComparer.Ordinal)) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"DI facade call not followed: {note}" } });
        while (Proofmesh.Adapter.CSharp.FrameworkRun.Bound.TryDequeue(out var also)) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"framework also bound {also}" } });
        if (warm is not null) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"framework bound in {files} of {projectOf.Count} files" } });
    }
}

// Binding on every core holds the bound bodies of many files at once (#799). Past half the memory budget (the heap's hard limit, which the host
// sets to the budget; else the machine's memory) the files bind one at a time and no model is kept for the rules. Facts do not depend on either.
var halfBudget = GC.GetGCMemoryInfo().TotalAvailableMemoryBytes / 2;
bool Pressed() => GC.GetTotalMemory(forceFullCollection: false) > halfBudget;
var oneAtATime = new object();

// Binds every body of a tree into its model: the first question inside a member binds the whole member, and the model keeps it.
static void Bind(SemanticModel model)
{
    foreach (var node in model.SyntaxTree.GetRoot().DescendantNodes())
        if (node is Microsoft.CodeAnalysis.CSharp.Syntax.InvocationExpressionSyntax or Microsoft.CodeAnalysis.CSharp.Syntax.BaseObjectCreationExpressionSyntax) model.GetSymbolInfo(node);
}

// A tree with text a conditional directive turned off: the parser skips it, so the declarations in it are not read.
static bool InactiveCode(SyntaxTree tree) =>
    tree.GetRoot() is { ContainsDirectives: true } root && root.DescendantTrivia(descendIntoTrivia: false).Any(t => t.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.DisabledTextTrivia));

async Task<AnalyzeResult> AnalyzeAsync(IReadOnlyList<string> paths)
{
    await EnsureLoadedAsync();
    var result = new AnalyzeResult();
    // Files bind on every core (#627); their facts are put together in the order asked, so the answer does not depend on the schedule.
    var all = new Extractor.FileFacts?[paths.Count];
    Progress($"analyzing {paths.Count} files from {paths.FirstOrDefault()}");
    Parallel.For(0, paths.Count, i =>
    {
        if (!treeByPath.TryGetValue(paths[i], out var tree) || !projectOf.TryGetValue(tree, out var project)) return;
        Extractor.FileFacts Facts() => Extractor.Relationships(project.Compilation.GetSemanticModel(tree, ignoreAccessibility: true), tree, index, project.DependenciesMissing, project.MissingPackages);
        if (Pressed()) lock (oneAtATime) all[i] = Facts();
        else all[i] = Facts();
    });
    for (var i = 0; i < paths.Count; i++)
    {
        var path = paths[i];
        if (all[i] is not { } facts)
        {
            // The Razor source generator is not run, so a build-evaluated compilation holds no tree to read a .razor file from (#881).
            result.FileResults.Add(new FileResult(path, "failed", new Dictionary<string, string>(), Razor.IsRazor(path) && mode == "trusted_build" ? "razor_not_read_in_trusted_build" : "not_in_any_project"));
            continue;
        }
        var gaps = index.RazorOf(treeByPath[path])?.Gaps.Select(g => g.Why).Distinct().ToList();
        result.Symbols.AddRange(index.SymbolsByPath.GetValueOrDefault(path) ?? []);
        result.Relationships.AddRange(facts.Relationships);
        result.FileResults.Add(new FileResult(path, "ok", new Dictionary<string, string>
        {
            // A region no define enables is skipped by the parser, so what it declares is not in the snapshot: the file's symbols are partial (#855).
            // A .razor construct the generator-free reading does not follow leaves the file's syntax partial, and the file says which (#881).
            ["text"] = "complete", ["syntax"] = gaps is { Count: > 0 } ? "partial" : "complete", ["symbols"] = InactiveCode(treeByPath[path]) ? "partial" : "complete", ["imports"] = "complete",
            ["references"] = "partial", ["resolved_calls"] = facts.Unresolved > 0 ? "partial" : "complete", ["framework"] = "partial",
        }, gaps is { Count: > 0 } ? $"razor: {string.Join("; ", gaps)}" : null));
    }
    return result;
}

/// <summary>Project structure and every framework rule: facts that read the whole workspace, so the core never caches them.</summary>
async Task<AnalyzeResult> WorkspaceAsync()
{
    await EnsureLoadedAsync();
    var result = new AnalyzeResult();
    result.Symbols.AddRange(pendingProjectFacts.Symbols); result.Relationships.AddRange(pendingProjectFacts.Relationships);
    result.Symbols.AddRange(extensionFacts.Symbols); result.Relationships.AddRange(extensionFacts.Relationships);
    result.Diagnostics.AddRange(loadDiagnostics);
    return result;
}

/// <summary>
/// One unit per project: a file's facts come from its project's compilation, which reads the project's files and those of every project
/// it references (the loader adds references transitively). Its fingerprint is what those files can read of each other, so an edit inside
/// a body re-analyses its own file. A name match reads every project, so a file whose calls it answers has a unit of its own.
/// Trusted builds load through MSBuild, where that mapping is not guaranteed.
/// </summary>
object[]? Units(bool fingerprints)
{
    // shortcut: trusted builds declare no units, so any change reanalyses every file; map MSBuild project references when that costs too much.
    if (mode == "trusted_build") return null;
    var unitOf = projects!.ToDictionary(p => p.Compilation, p => p.ProjectPath.Length > 0 ? p.ProjectPath : p.Name);
    var parts = index.PartIds();
    string Hash<T>(T value) => Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(value)));
    // A file no other file can read is left out of its project's unit and keyed by its own content and the project's unit, so adding it re-analyses only it (#800).
    // A file whose types other files name only in bodies is left out too, and each of those files is keyed by it (#1241). A file linked into several projects is never left out.
    // The assemblies each tree's projects compile against: a file binds a declaration only in its own project or one it references (#1261).
    var visible = new Dictionary<SyntaxTree, HashSet<string>>();
    foreach (var p in projects!)
    {
        var sees = p.Compilation.References.OfType<CompilationReference>().Select(r => r.Compilation.AssemblyName ?? "").Append(p.Compilation.AssemblyName ?? "").ToHashSet(StringComparer.Ordinal);
        foreach (var t in p.Trees) (visible.TryGetValue(t, out var v) ? v : visible[t] = new(StringComparer.Ordinal)).UnionWith(sees);
    }
    // The unit step has its own label, so a slow one is not reported under the last framework rule (#1268).
    if (fingerprints) { InitializeProgress("units", 0, 1); Progress("units: the files other files can bind"); }
    var unitsStarted = Stopwatch.GetTimestamp();
    // A warm process keeps the step's last result and reuses it while nothing it read changed (#1282): each tree's own assembly and those it sees fix what `sees` answers for it.
    var (unnamed, named, kept, byNames) = fingerprints
        ? index.Unnamed(projectOf.Keys.ToList(), projects!.SelectMany(p => p.Trees.Distinct()).GroupBy(t => t).Where(g => g.Count() == 1 && index.PathOf(g.Key) is not null).Select(g => g.Key).ToHashSet(), readAgain,
            (reader, declaring) => !visible.TryGetValue(reader, out var v) || v.Contains(projectOf[declaring].Compilation.AssemblyName ?? ""),
            warm is null ? null : (SyntaxTree t) => $"{projectOf[t].Compilation.AssemblyName}\0{string.Join(',', (visible.GetValueOrDefault(t) ?? []).Order(StringComparer.Ordinal))}")
        : ([], [], [], []);
    if (fingerprints)
        Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"units: {unnamed.Count} files left out of their projects' units, {named.Count} files keyed by them ({named.Sum(n => n.Value.Count)} keys), in {(long)Stopwatch.GetElapsedTime(unitsStarted).TotalMilliseconds} ms" } });
    if (fingerprints && index.UnitsReused) Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = "units reused from the last index" } });
    // Why a file a warm process read again (one added or edited) stays in its project's unit, which re-keys the project and those that reference it (#1253).
    foreach (var (tree, why) in kept.OrderBy(k => index.PathOf(k.Key), StringComparer.Ordinal))
        Send(new { jsonrpc = "2.0", method = "log", @params = new { level = "debug", message = $"{index.PathOf(tree)} stays in its project's unit: {why}" } });
    // A private method is left out of its file's compilation input (#1172): one of a type with other parts counts here, since they read it.
    var hiddenOf = fingerprints ? projectOf.Keys.ToDictionary(t => t, t => index.Hidden(t).ToList()) : [];
    var units = projects!.Select(p => (object)new
    {
        id = unitOf[p.Compilation],
        files = p.Trees.Where(t => !unnamed.Contains(t)).Select(index.PathOf).OfType<string>().Distinct().Order(StringComparer.Ordinal).ToArray(),
        depends_on = p.Compilation.References.OfType<CompilationReference>().Select(r => unitOf.GetValueOrDefault(r.Compilation)).OfType<string>().Distinct().Order(StringComparer.Ordinal).ToArray(),
        fingerprint = fingerprints ? Hash(p.Trees.Where(t => !unnamed.Contains(t)).Select(t => new { path = index.PathOf(t), input = index.CompilationInputOf(t), parts = parts[t], shared = hiddenOf.GetValueOrDefault(t)?.Where(h => h.Shared).Select(h => h.Declaration) })) : null,
    });
    if (fingerprints)
        units = units
            .Concat(unnamed.OrderBy(t => index.PathOf(t), StringComparer.Ordinal).Select(t => (object)new { id = $"unnamed {index.PathOf(t)}", files = new[] { index.PathOf(t) }, depends_on = new[] { unitOf[projectOf[t].Compilation] } }))
            .Concat(named.Select(n => (Path: index.PathOf(n.Key), Read: n.Value.Distinct().Select(t => new { path = index.PathOf(t), input = byNames.Contains((n.Key, t)) ? index.CompilationInputOf(t, n.Key) : index.CompilationInputOf(t) }).OrderBy(t => t.path, StringComparer.Ordinal).ToList()))
                .Where(n => n.Path is not null).OrderBy(n => n.Path, StringComparer.Ordinal).Select(n => (object)new { id = $"types named in {n.Path}", files = new[] { n.Path }, fingerprint = Hash(n.Read) }))
            .Concat(Extractor.NameMatches(projectOf.Keys, index).Select(m => (object)new { id = $"name matches of {index.PathOf(m.Tree)}", files = new[] { index.PathOf(m.Tree) }, fingerprint = Hash(m.Answers) }))
            // A file that names a namespace in a `using` imports every file with a type in it, a file no other file reads included (#844): keyed by those files.
            .Concat(projectOf.AsParallel().AsOrdered().Select(t => (Path: index.PathOf(t.Key), Imports: Extractor.UsingImports(t.Value.Compilation.GetSemanticModel(t.Key, ignoreAccessibility: true), index).Select(u => u.Path).ToList()))
                .Where(u => u.Path is not null && u.Imports.Count > 0).Select(u => (object)new { id = $"usings of {u.Path}", files = new[] { u.Path }, fingerprint = Hash(u.Imports) }));
    if (fingerprints)
    {
        // Any other private method left out is read only by the files that write its name: each is keyed by those it names in other files,
        // its own being in its content, so an edit that adds one still patches.
        var hidden = hiddenOf.SelectMany(t => t.Value.Where(h => !h.Shared).Select(h => (h.Name, Tree: t.Key, Declaration: $"{index.PathOf(t.Key)}\n{h.Declaration}")))
            .ToLookup(h => h.Name, StringComparer.Ordinal);
        if (hidden.Count > 0)
            units = units.Concat(projectOf.Keys.AsParallel().AsOrdered()
                .Select(t => (Path: index.PathOf(t), Read: t.GetRoot().DescendantTokens()
                    // A method's own name declares it and binds nothing (each generated Razor component declares the same private helper).
                    .Where(k => k.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.IdentifierToken) && k.Parent is not Microsoft.CodeAnalysis.CSharp.Syntax.MethodDeclarationSyntax).Select(k => k.ValueText)
                    .Where(hidden.Contains).Distinct().Order(StringComparer.Ordinal).SelectMany(n => hidden[n].Where(h => h.Tree != t).Select(h => h.Declaration).Order(StringComparer.Ordinal)).ToList()))
                .Where(u => u.Path is not null && u.Read.Count > 0).Select(u => (object)new { id = $"private methods named in {u.Path}", files = new[] { u.Path }, fingerprint = Hash(u.Read) }));
    }
    return units.ToArray();
}

// Answers one index's requests; true once it answered shutdown.
async Task<bool> Serve(TextReader reader)
{
    while (await reader.ReadLineAsync() is { } line)
    {
        JsonNode? req;
        try { req = JsonNode.Parse(line); } catch (JsonException) { continue; }
        var id = req?["id"]?.GetValue<int>();
        var method = req?["method"]?.GetValue<string>();
        current.Busy = true;
        try
        {
            switch (method)
            {
                case "initialize":
                {
                    var p = req!["params"]!;
                    mode = p["analysis_mode"]?.GetValue<string>() == "trusted_build" ? "trusted_build" : "no_execution";
                    var files = p["files"]!.AsArray().Select(f => (Path: f!["path"]!.GetValue<string>(), Language: f["language"]!.GetValue<string>())).ToList();
                    var root = p["workspace"]!.GetValue<string>();
                    var configText = files.Where(f => f.Language == "csharp-config").ToDictionary(f => f.Path, f => File.ReadAllText(Path.Combine(root, f.Path)));
                    workspace = new CapturedWorkspace(root, files.Where(f => f.Language is "csharp" or "razor").Select(f => f.Path).ToList(), configText);
                    extensionPaths = p["config"]?["extensions"]?.AsArray().Select(x => x!.GetValue<string>()).ToList() ?? [];
                    conventions = p["config"]?["conventions"]?.DeepClone();
                    clients = p["config"]?["clients"]?.DeepClone();
                    // A warm process keeps nothing when what shapes the projects changed since its last index (#1164).
                    warm?.Begin(WarmCache.ShapeOf(mode, workspace, p["config"]?.ToJsonString()));
                    // The declarations a warm process read are kept with its trees (#1194); a trusted build reads every tree anew.
                    if (warm is not null && mode == "no_execution") index = warm.Index ??= new();
                    var toolchain = new Dictionary<string, string> { ["roslyn"] = roslynVersion ?? "unknown", ["dotnet"] = Environment.Version.ToString() };
                    if (Toolchain.PackDirectory("Microsoft.NETCore.App.Ref") is { } core) toolchain["netcore_ref"] = Path.GetFileName(Path.GetDirectoryName(Path.GetDirectoryName(core))!)!;
                    // The adapter's own build is part of snapshot identity, so changed rules never reuse a snapshot built by older ones.
                    toolchain["adapter_build"] = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(typeof(DeclarationIndex).Assembly.Location)))[..16];
                    // Loading here, not at the first analyze, lets the manifest list exactly the external inputs the analysis reads.
                    await EnsureLoadedAsync();
                    foreach (var pack in new[] { "Microsoft.NETCore.App.Ref", "Microsoft.AspNetCore.App.Ref" }) if (Toolchain.PackInput(pack) is { } input) externalInputs.Add(input);
                    foreach (var ext in extensionPaths) toolchain[$"extension:{Path.GetFileName(ext)}"] = File.Exists(ext) ? Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(ext)))[..16] : "missing";
                    Send(new { jsonrpc = "2.0", id, result = new
                    {
                        adapter = new { id = "csharp", version = AdapterVersion, protocol_version = "1.3", languages = new[] { "csharp", "razor" }, toolchain },
                        capabilities = new Dictionary<string, bool> { ["syntax"] = true, ["symbols"] = true, ["imports"] = true, ["resolved_calls"] = true, ["references"] = true, ["framework"] = true },
                        external_inputs = externalInputs.ToArray(),
                        analysis_mode = mode,
                        units = Units(p["config"]?["unit_fingerprints"]?.GetValue<bool>() == true),
                    } });
                    break;
                }
                case "workspace":
                    Send(new { jsonrpc = "2.0", id, result = await WorkspaceAsync() });
                    break;
                case "analyze":
                    Send(new { jsonrpc = "2.0", id, result = await AnalyzeAsync(req!["params"]!["paths"]!.AsArray().Select(x => x!.GetValue<string>()).ToList()) });
                    break;
                case "shutdown":
                    Send(new { jsonrpc = "2.0", id, result = new { } });
                    return true;
                case "exit":
                    // A warm process another build of the adapter replaces (#1164).
                    Environment.Exit(0);
                    break;
                default:
                    Send(new { jsonrpc = "2.0", id, error = new { code = -32601, message = $"unknown method {method}" } });
                    break;
            }
        }
        catch (Exception ex)
        {
            // A parallel step wraps what failed: the error names the first failure, as a sequential one did.
            var cause = ex is AggregateException { InnerExceptions: [var first, ..] } ? first : ex;
            // What a failed request half built is not kept for the next index (#1194).
            warm?.Clear();
            Send(new { jsonrpc = "2.0", id, error = new { code = -32603, message = $"{cause.GetType().Name}: {cause.Message}" } });
        }
        finally
        {
            current.Busy = false;
        }
    }
    return false;
}

if (args is not ["--serve", var socketPath])
{
    using var stdin = new StreamReader(Console.OpenStandardInput());
    await Serve(stdin);
    return 0;
}

// A warm process (#1164), as the TypeScript adapter's (#625): the host starts it with `--serve <socket>` and connects to it for each index
// of one repository, one at a time; a second connection is refused, and the host starts the adapter cold for it. It leaves when idle for
// PROOFMESH_WARM_IDLE_MS, after an index that left it over PROOFMESH_WARM_MAX_MB resident (the host sets it to the adapter's memory budget, #1192), and after an index that loaded extensions,
// which a process cannot load again once they change.
var idle = TimeSpan.FromMilliseconds(int.TryParse(Environment.GetEnvironmentVariable("PROOFMESH_WARM_IDLE_MS"), out var idleMs) && idleMs > 0 ? idleMs : 15 * 60_000);
var maxBytes = (long.TryParse(Environment.GetEnvironmentVariable("PROOFMESH_WARM_MAX_MB"), out var maxMb) && maxMb > 0 ? maxMb : 4096) * 1048576;
var listener = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
listener.Bind(new UnixDomainSocketEndPoint(socketPath));
if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(socketPath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
listener.Listen();
AppDomain.CurrentDomain.ProcessExit += (_, _) => { foreach (var f in new[] { socketPath, $"{socketPath}.pid" }) try { File.Delete(f); } catch (IOException) { } };
var busy = 0;
var connections = new System.Collections.Concurrent.BlockingCollection<Socket>();
// The files the host names this process by (warm.ts): once a build replaces them an index starts another process, so this one leaves rather
// than serve one more index with the old code (#1227). Their bytes are hashed only when their size or time changes.
var own = typeof(WorkState).Assembly.Location;
string[] ownFiles = [own, Path.ChangeExtension(own, ".deps.json")];
string Stamp() => string.Join('\n', ownFiles.Select(f => new FileInfo(f) is { Exists: true } i ? $"{i.Length} {i.LastWriteTimeUtc.Ticks}" : ""));
string Bytes() => string.Join('\n', ownFiles.Select(f => { try { return Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(f))); } catch (Exception) { return ""; } }));
var (builtStamp, builtBytes, rebuilt) = (Stamp(), Bytes(), false);
bool Rebuilt()
{
    if (rebuilt || Stamp() is var now && now == builtStamp) return rebuilt;
    builtStamp = now;
    return rebuilt = Bytes() != builtBytes;
}
var tick = TimeSpan.FromMilliseconds(Math.Min(1000, idle.TotalMilliseconds));
// The next index's connection, or none once idle for PROOFMESH_WARM_IDLE_MS or rebuilt.
Socket? Next(TimeSpan wait)
{
    for (var waited = TimeSpan.Zero; waited < wait; waited += tick)
    {
        if (Rebuilt()) return null;
        if (connections.TryTake(out var s, tick)) return s;
    }
    return null;
}
new Thread(() =>
{
    while (true)
    {
        Socket s;
        try { s = listener.Accept(); } catch (Exception) { return; }
        if (Interlocked.Exchange(ref busy, 1) == 1) s.Dispose();
        else connections.Add(s);
    }
}) { IsBackground = true, Name = "accept" }.Start();
var cleanStdout = stdout;
for (var connection = Next(idle); connection is not null; )
{
    if (Rebuilt()) { connection.Dispose(); break; }
    var answered = false;
    using (var stream = new NetworkStream(connection, ownsSocket: true))
    {
        stdout = stream;
        try { answered = await Serve(new StreamReader(stream)); }
        catch (Exception) { /* the index is gone */ }
        lock (sendLock) stdout = cleanStdout;
    }
    // Anything kept from an index that did not end with shutdown is dropped: the next one loads cold.
    if (!answered) warm!.Clear();
    var leave = extensionPaths.Count > 0;
    workspace = null; mode = "no_execution"; extensionPaths = []; conventions = clients = null; index = new(); treeByPath = new(); projectOf = new(); projects = null;
    pendingProjectFacts = new(); loadDiagnostics = new(); extensionFacts = new(); externalInputs = new(StringComparer.Ordinal); initStage = null;
    Declarations.Forget();
    if (leave) break;
    Volatile.Write(ref busy, 0);
    // Measured once the index that just ended has sealed (a collection beside it would slow it), and only if no other index came.
    if ((connection = Next(TimeSpan.FromSeconds(5))) is not null) continue;
    if (Rebuilt()) break;
    GC.Collect();
    // Why it leaves, for the next index to say at info level (#1192).
    if (Environment.WorkingSet is var resident && resident > maxBytes) { try { File.WriteAllText($"{socketPath}.left", $"{{\"resident_mb\":{resident / 1048576},\"cap_mb\":{maxBytes / 1048576}}}"); } catch (IOException) { } break; }
    connection = Next(idle);
}
// Exit, not return: closing the listener would wait on the thread blocked in Accept.
Environment.Exit(0);
return 0;

sealed class WorkState
{
    public volatile bool Busy;
    public volatile string Message = "starting";
}
