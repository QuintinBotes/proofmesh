using System.Security.Cryptography;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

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

    public void Clear()
    {
        shape = "";
        Index = null;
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
