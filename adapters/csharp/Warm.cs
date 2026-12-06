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
/// The framework stage of a warm process's last index (#1196): its facts and diagnostics, each file's tree and project, each project's files and
/// reference assemblies in order, and the files any fact cites. The next index keeps it when every file that changed changed only inside
/// method or accessor bodies, no fact cites the file, and the rules find the same in the file before and after (<see cref="Probe"/>):
/// then no other file binds differently and the file adds nothing to what the rules gather, so the stage would find what it found.
/// Anything else (a file added, removed or in several projects, a Razor file, another reference assembly) runs the whole stage.
/// </summary>
public sealed record FrameworkRun(AnalyzeResult Facts, List<Diagnostic> Diagnostics, Dictionary<string, (SyntaxTree Tree, LoadedProject Project)> Files, List<(string Project, List<string?> Paths, List<MetadataReference> Metadata)> Projects, HashSet<string> Shared, HashSet<string> Cited)
{
    public static FrameworkRun Of(AnalyzeResult facts, List<Diagnostic> diagnostics, List<LoadedProject> projects, DeclarationIndex index)
    {
        var files = new Dictionary<string, (SyntaxTree, LoadedProject)>(StringComparer.Ordinal);
        // A file in several projects is read by each, so a change to it runs the whole stage.
        var shared = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in projects) foreach (var t in p.Trees.Distinct()) if (index.PathOf(t) is { } path && !files.TryAdd(path, (t, p))) shared.Add(path);
        var cited = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in facts.Symbols) cited.Add(s.Path);
        foreach (var r in facts.Relationships) { cited.Add(r.Site.Path); foreach (var f in new[] { r.Source.File, r.Target?.File }) if (f is not null) cited.Add(f); }
        return new(facts, diagnostics, files, projects.Select(Shape).ToList(), shared, cited);

        (string, List<string?>, List<MetadataReference>) Shape(LoadedProject p) =>
            ($"{p.ProjectPath}\0{p.Name}", p.Trees.Select(index.PathOf).ToList(), p.Compilation.References.Where(r => r is not CompilationReference).ToList());
    }

    /// <summary>The paths of the files whose trees changed since this run, or null when the whole stage must run again.</summary>
    public List<string>? Changed(List<LoadedProject> projects, DeclarationIndex index)
    {
        var now = Of(new(), [], projects, index);
        if (now.Projects.Count != Projects.Count || now.Files.Count != Files.Count) return null;
        for (var i = 0; i < Projects.Count; i++)
            if (now.Projects[i].Project != Projects[i].Project || !now.Projects[i].Paths.SequenceEqual(Projects[i].Paths) || !now.Projects[i].Metadata.SequenceEqual(Projects[i].Metadata)) return null;
        var changed = new List<string>();
        foreach (var (path, (tree, _)) in now.Files)
        {
            if (!Files.TryGetValue(path, out var was)) return null;
            if (was.Tree == tree) continue;
            if (Razor.IsRazor(path) || Shared.Contains(path) || Cited.Contains(path) || !SameSurface(was.Tree, tree)) return null;
            changed.Add(path);
        }
        return changed;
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

    private sealed class Bodiless : CSharpSyntaxRewriter
    {
        private static readonly Bodiless Instance = new();
        public static SyntaxNode Strip(SyntaxNode root) => Instance.Visit(root)!;
        public override SyntaxNode? Visit(SyntaxNode? node) =>
            node is BlockSyntax or ArrowExpressionClauseSyntax && node.Parent is MethodDeclarationSyntax or OperatorDeclarationSyntax or ConversionOperatorDeclarationSyntax or DestructorDeclarationSyntax or AccessorDeclarationSyntax
                ? null : base.Visit(node);
    }

    /// <summary>
    /// What every built-in rule gathers from one file read alone, without positions, or null when they emit a fact from it. Rules gather
    /// across files only by adding, so a file the rules read alone the same way before and after an edit adds the same to a whole run.
    /// </summary>
    public static string? Probe(LoadedProject p, SyntaxTree tree, DeclarationIndex index, IReadOnlyList<IExtractor> fresh)
    {
        var facts = 0;
        var declared = new HashSet<string>(StringComparer.Ordinal);
        var registry = new ServiceRegistry();
        var dispatches = new DispatchRegistry();
        var context = new ExtractionContext(p.Compilation, new ProjectFacts(p.Name, p.ProjectPath, p.Directory), [tree], index, _ => facts++, _ => facts++, declared, registry, dispatches);
        var text = new StringBuilder();
        try
        {
            foreach (var x in fresh) x.Extract(context);
            foreach (var x in fresh) x.Finish();
            if (facts > 0) return null;
            var seen = new HashSet<object>(ReferenceEqualityComparer.Instance);
            foreach (var root in fresh.Cast<object>().Append(declared).Append(registry).Append(dispatches)) Write(text, root, seen, 0);
        }
        catch (Exception) { return null; }
        return text.ToString();
    }

    // Writes a rule's state: symbols by name, syntax by text, and the compilations, models and contexts it holds left out, as they differ in every run.
    private static void Write(StringBuilder text, object? value, HashSet<object> seen, int depth)
    {
        switch (value)
        {
            case null: text.Append("null;"); return;
            case string or Enum or decimal: text.Append(value).Append(';'); return;
            case var primitive when primitive.GetType().IsPrimitive: text.Append(primitive).Append(';'); return;
            case ISymbol symbol: text.Append(symbol.Kind).Append(' ').Append(symbol.ToDisplayString()).Append(';'); return;
            case SyntaxNode node: text.Append(node.Kind()).Append(' ').Append(node).Append(';'); return;
            case System.Text.Json.Nodes.JsonNode json: text.Append(json.ToJsonString()).Append(';'); return;
            case ExtractionContext or SemanticModel or Compilation or SyntaxTree or Delegate or Type: text.Append("-;"); return;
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
