using System.Security.Cryptography;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace Proofmesh.Adapter.CSharp;

/// <summary>Every indexed file and declaration: paths, byte ranges, and the local IDs relationships point at.</summary>
public sealed class DeclarationIndex
{
    private sealed record FileEntry(string Path, int Bom, int[] ByteAt, int LineCount, string? CompilationInput, RazorEntry? Razor = null);

    /// <summary>A .razor or .cshtml file read as generated C# (#881): the generated tree's characters stand for the file's, and a range is cited in the file's bytes and lines.</summary>
    private sealed record RazorEntry(RazorTree Tree, int[] OrigByte, int[] OrigLine);

    private readonly Dictionary<SyntaxTree, FileEntry> files = [];
    private readonly Dictionary<ISymbol, string> bySymbol = new(SymbolEqualityComparer.Default);
    private readonly Dictionary<SyntaxNode, string> byNode = [];
    private readonly Dictionary<string, List<FactSymbol>> symbolsByPath = [];
    private readonly Dictionary<string, string> moduleByPath = [];
    private readonly HashSet<SyntaxTree> indexed = [];
    // Read by files analysed in parallel (#627), so the caches filled while answering are concurrent.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<Compilation, System.Collections.Concurrent.ConcurrentDictionary<INamespaceSymbol, string[]>> namespaceImports = [];

    public IReadOnlyDictionary<string, List<FactSymbol>> SymbolsByPath => symbolsByPath;
    private readonly Dictionary<string, string> pathById = [];
    public string? PathOfId(string id) => pathById.GetValueOrDefault(id);
    public string? ModuleOf(string path) => moduleByPath.GetValueOrDefault(path);
    public bool Has(SyntaxTree tree) => files.ContainsKey(tree);
    public bool Indexed(SyntaxTree tree) => indexed.Contains(tree);
    internal string? CompilationInputOf(SyntaxTree tree) => files[tree].CompilationInput;

    /// <summary>
    /// What <paramref name="reader"/> can read of a tree it reaches only through names (#1290): the tree's compilation input without each
    /// ordinary member of a class, struct, interface or record whose names the reader never writes and that the language binds only by its
    /// name (<see cref="Surfaces.BoundWithoutName"/>), a constant field excepted, whose value other constants read. A file binds such a member
    /// only by writing its name, so renaming or changing it keys only the files that write the old or the new name. The whole input for a
    /// tree with a syntax error or a directive, or a Razor file.
    /// </summary>
    internal string? CompilationInputOf(SyntaxTree tree, SyntaxTree reader)
    {
        if (tree.GetRoot() is not CompilationUnitSyntax { ContainsDiagnostics: false, ContainsDirectives: false } root || files[tree].Razor is not null) return CompilationInputOf(tree);
        var writes = treeReads.GetValue(reader, ReadTree).Bound.ToHashSet(StringComparer.Ordinal);
        return Convert.ToHexStringLower(Surface(root, n => n is MemberDeclarationSyntax m and not (BaseTypeDeclarationSyntax or DelegateDeclarationSyntax) && m.Parent is TypeDeclarationSyntax
            && !(m is FieldDeclarationSyntax f && f.Modifiers.Any(SyntaxKind.ConstKeyword)) && !Surfaces.BoundWithoutName(m) && !Surfaces.NamesOf(m).Any(writes.Contains)));
    }

    // Namespace membership and symbol binding can differ between compilations, even for the same linked file.
    internal IReadOnlyList<string> NamespacePaths(Compilation compilation, INamespaceSymbol ns)
    {
        var byNamespace = namespaceImports.GetOrAdd(compilation, _ => new(SymbolEqualityComparer.Default));
        return byNamespace.GetOrAdd(ns, n => n.GetTypeMembers().Select(LocalIdOf).OfType<string>().Select(PathOfId).OfType<string>().Distinct().ToArray());
    }

    public void AddTree(SyntaxTree tree, string path, byte[] bytes) => AddTree(tree, path, bytes, fingerprint: false);

    internal void AddTree(SyntaxTree tree, string path, byte[] bytes, bool fingerprint)
    {
        var text = tree.GetText().ToString();
        var bom = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        var map = new int[text.Length + 1];
        var b = bom;
        for (var i = 0; i < text.Length; i++)
        {
            map[i] = b;
            var c = text[i];
            if (c < 0x80) b += 1;
            else if (c < 0x800) b += 2;
            else if (char.IsHighSurrogate(c) && i + 1 < text.Length) { b += 4; map[++i] = b - 4; }
            else b += 3;
        }
        map[text.Length] = b;
        var lines = tree.GetText().Lines.Count;
        if (text.EndsWith('\n')) lines--;
        string? input = null;
        if (fingerprint)
        {
            var root = (CompilationUnitSyntax)tree.GetRoot();
            // A parser's recovery can read anything, so a file with a syntax error counts whole.
            input = Convert.ToHexStringLower(root.ContainsDiagnostics ? SHA256.HashData(bytes) : Surface(root));
        }
        files[tree] = new FileEntry(path, bom, map, Math.Max(1, lines), input);
    }

    /// <summary>Adds the tree a .razor or .cshtml file generates (#881): ranges of its declarations and facts are those of the file's own text.</summary>
    public void AddRazorTree(SyntaxTree tree, string path, byte[] bytes, string text, RazorTree razor)
    {
        var bom = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        var origByte = new int[text.Length + 1];
        var origLine = new int[text.Length + 1];
        var b = bom;
        var line = 1;
        for (var i = 0; i < text.Length; i++)
        {
            origByte[i] = b;
            origLine[i] = line;
            var c = text[i];
            if (c == '\n') line++;
            if (c < 0x80) b += 1;
            else if (c < 0x800) b += 2;
            else if (char.IsHighSurrogate(c) && i + 1 < text.Length) { b += 4; origByte[i + 1] = b - 4; origLine[i + 1] = line; i++; }
            else b += 3;
        }
        origByte[text.Length] = b;
        origLine[text.Length] = line;
        var byteAt = razor.Map.Select(k => origByte[k]).ToArray();
        var root = (CompilationUnitSyntax)tree.GetRoot();
        // A syntax error counts the generated C# whole, not the file's bytes: markup the generator leaves out is read by no binder (#1225).
        var input = Convert.ToHexStringLower(root.ContainsDiagnostics ? SHA256.HashData(Utf8(razor.Code.ReplaceLineEndings("\n"))) : Surface(root));
        files[tree] = new FileEntry(path, bom, byteAt, Math.Max(1, text.EndsWith('\n') ? line - 1 : line), input, new RazorEntry(razor, origByte, origLine));
    }

    public RazorTree? RazorOf(SyntaxTree tree) => files.TryGetValue(tree, out var f) ? f.Razor?.Tree : null;

    /// <summary>The range of text a .razor file itself holds, by the indexes of its characters.</summary>
    internal FactRange RazorRange(SyntaxTree tree, int start, int end)
    {
        var r = files[tree].Razor!;
        var last = r.OrigByte.Length - 1;
        end = Math.Clamp(end, 0, last);
        start = Math.Clamp(start, 0, end);
        if (start == end && start > 0) start--;
        return new FactRange(r.OrigByte[start], r.OrigByte[end], r.OrigLine[start], r.OrigLine[end]);
    }

    /// <summary>Whether a span of a generated tree is text the file did not write itself: a `using` an imports file lends it.</summary>
    internal bool IsInherited(SyntaxTree tree, TextSpan span) => files[tree].Razor?.Tree.Inherited.Any(i => span.Start < i.Start + i.Length && i.Start < span.End) == true;

    /// <summary>
    /// What the facts of other files can depend on: every token and directive outside the bodies a binder never enters from another file.
    /// Whitespace and comments count for nothing, since a local ID holds no position and documentation comments are not parsed.
    /// </summary>
    internal static byte[] Surface(CompilationUnitSyntax root, Func<SyntaxNode, bool>? unread = null)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        void Add(string s) { hash.AppendData(BitConverter.GetBytes(s.Length)); hash.AppendData(Utf8(s)); }
        void Directives(IEnumerable<SyntaxTrivia> trivia)
        {
            foreach (var t in trivia)
                if (t.IsDirective || t.IsKind(SyntaxKind.DisabledTextTrivia)) Add(t.ToFullString());
        }
        foreach (var item in root.DescendantNodesAndTokens(n => !IsBody(n) && !IsHidden(n) && unread?.Invoke(n) != true))
        {
            if (item.AsNode() is { } node)
            {
                // A private method is left out, but a directive before it (an `#endregion` closing the type's last region) is not.
                if (IsHidden(node)) Directives(node.GetLeadingTrivia());
                if (!IsBody(node)) continue;
                if (node.ContainsDirectives) Directives(node.DescendantTrivia());
                // That there is a body still counts: it tells a partial method's implementation and an interface's default member.
                Add(node.Kind().ToString());
                continue;
            }
            var token = item.AsToken();
            if (token.HasLeadingTrivia) Directives(token.LeadingTrivia);
            Add(token.Text);
            if (token.HasTrailingTrivia) Directives(token.TrailingTrivia);
        }
        return hash.GetHashAndReset();
    }

    /// <summary>
    /// The private methods <see cref="Surface"/> leaves out (#1172): each method's name, its declaration without the body, and whether its
    /// type has other parts, which read it. The binder ignores accessibility, so a file that writes the name can bind one; no other file can.
    /// </summary>
    internal IEnumerable<(string Name, string Declaration, bool Shared)> Hidden(SyntaxTree tree) => tree.GetRoot() is CompilationUnitSyntax { ContainsDiagnostics: false } root
        ? root.DescendantNodes(n => !IsBody(n)).OfType<MethodDeclarationSyntax>().Where(IsHidden).Select(m => (m.Identifier.ValueText,
            string.Join(' ', m.DescendantTokens(n => !IsBody(n)).Select(t => t.Text)), !byNode.TryGetValue(m.Parent!, out var id) || !partsOf.TryGetValue(id, out var parts) || parts.Count > 1))
        : [];

    /// <summary>Method names a pattern (foreach, await, a query, a collection initializer, a deconstruction) or a framework rule binds without the reading file writing them.</summary>
    private static readonly HashSet<string> BoundByConvention = new(StringComparer.Ordinal)
    {
        "Handle", "HandleAsync", "Consume", "Main", "GetEnumerator", "GetAsyncEnumerator", "MoveNext", "MoveNextAsync", "Dispose", "DisposeAsync",
        "GetAwaiter", "GetResult", "OnCompleted", "UnsafeOnCompleted", "Add", "Deconstruct", "Slice", "GetPinnableReference",
        "Select", "SelectMany", "Where", "OrderBy", "OrderByDescending", "ThenBy", "ThenByDescending", "GroupBy", "Join", "GroupJoin", "Cast",
    };

    /// <summary>
    /// A private method of a class, struct or record, the only method of its declaration with its name: only its own type reads it, or a
    /// file that writes its name; the other parts of a partial type are read with the project (<see cref="Hidden"/>). Not private protected,
    /// which derived types read; not an overload, whose local ID numbers the others; not a partial method; not a constructor; not an
    /// extension method; not a name bound by convention; no directive inside.
    /// </summary>
    private static bool IsHidden(SyntaxNode node) => node is MethodDeclarationSyntax { Parent: ClassDeclarationSyntax or StructDeclarationSyntax or RecordDeclarationSyntax } m
        && m.Parent is TypeDeclarationSyntax type && !m.Modifiers.Any(SyntaxKind.PartialKeyword)
        && m.Modifiers.Any(SyntaxKind.PrivateKeyword) && !m.Modifiers.Any(SyntaxKind.ProtectedKeyword) && (!m.ContainsDirectives || !m.WithoutLeadingTrivia().ContainsDirectives)
        && m.ParameterList.Parameters.FirstOrDefault()?.Modifiers.Any(SyntaxKind.ThisKeyword) != true
        && !BoundByConvention.Contains(m.Identifier.ValueText) && !m.Identifier.ValueText.StartsWith("Execute", StringComparison.Ordinal)
        && type.Members.OfType<MethodDeclarationSyntax>().Count(o => o.Identifier.ValueText == m.Identifier.ValueText) == 1;

    /// <summary>
    /// The body of a member, or the initializer of a field or property: nothing outside it can bind to a name in it, and its member's type is written.
    /// A constant's value, a `var` field's initializer (which the compiler still infers from), an accessor that uses `field` (which makes the
    /// property an automatic one) and top-level statements (whose names other files see) are read from outside, so they are not bodies here.
    /// </summary>
    private static bool IsBody(SyntaxNode node) => node switch
    {
        BlockSyntax or ArrowExpressionClauseSyntax => node.Parent switch
        {
            BaseMethodDeclarationSyntax => true,
            AccessorDeclarationSyntax or BasePropertyDeclarationSyntax => !node.DescendantTokens().Any(t => t.Text == "field"),
            _ => false,
        },
        EqualsValueClauseSyntax => node.Parent switch
        {
            PropertyDeclarationSyntax => true,
            VariableDeclaratorSyntax { Parent: VariableDeclarationSyntax { Parent: BaseFieldDeclarationSyntax field } declaration } => !field.Modifiers.Any(SyntaxKind.ConstKeyword) && !declaration.Type.IsVar,
            _ => false,
        },
        _ => false,
    };

    // The most files that can bind a tree, for it to leave its project's unit (#1268); the walk through its names stops once more than this many write one (#1281).
    internal const int ReachLimit = 500;

    /// <summary>What <see cref="Unnamed"/> reads of one tree, kept with the tree so a warm process reads a tree it kept only once (#1282). <c>Key</c> hashes all of it.</summary>
    private sealed record TreeRead(CompilationUnitSyntax Root, HashSet<string> Names, HashSet<string> Exposed, HashSet<string> Namespaces, string[] Bound, string Key);

    private readonly System.Runtime.CompilerServices.ConditionalWeakTable<SyntaxTree, TreeRead> treeReads = new();

    // The last result, by the paths of its trees, with the key of all it read (#1282).
    private (string Key, HashSet<string> Trees, Dictionary<string, List<string>> Named, Dictionary<string, string> Kept, HashSet<(string, string)> ByName)? lastUnits;

    /// <summary>Whether the last <see cref="Unnamed"/> reused the result before it, for the debug log (#1282).</summary>
    internal bool UnitsReused { get; private set; }

    /// <summary>
    /// The trees no other tree can read (#800), of <paramref name="candidates"/>, with, for each tree, the trees left out whose names it writes
    /// (#1241). A tree is left out when it holds nothing another file reads without writing its name (an extension method, a global using, an
    /// assembly attribute, a top-level statement) and no syntax error, and no part of a type split across trees. A member is reached through
    /// its type's name, so when no other tree writes a name it declares (a type outside a type, a type named `XAttribute` also as `X`, a
    /// namespace no other tree declares or encloses) where a third file could reach it (outside a body, other than as the name a member,
    /// variable or parameter declares, a namespace a `using` imports or a namespace declaration), adding, editing or removing such a tree
    /// changes the facts of no other file but the trees that write one of its names, which a unit of the writing tree's own keys by it, and
    /// the imports of a `using` that names its namespace, which a unit of the using file's own keys (#844). When another tree does write one
    /// there, a third file reaches it through the declarations that write it: the names are followed through them (<see cref="Surfaces.Reach"/>,
    /// over the trees <paramref name="sees"/> says can see it), and each tree that writes one is keyed by it (#1261), but for one that writes
    /// only held names, and by only the members whose names it writes unless it derives from a reached type (<c>ByName</c>, #1290); a tree stays in when a
    /// global using of a project that sees it imports its namespace or names one as a type it imports (#1269), which a file reads without
    /// writing it, when one is a contextual keyword, or when more than <see cref="ReachLimit"/> files can bind it (#1268, #1281). For each tree of
    /// <paramref name="report"/> that stays in, <c>Kept</c> says why (#1253). Given <paramref name="scope"/>, a string per tree that fixes what
    /// <paramref name="sees"/> answers for it, the result is kept with the key of all the step read, and the next call whose key is equal (a
    /// body edit that changes no name, header or surface) reuses it (#1282); a tree a warm process kept is read once in any case.
    /// </summary>
    internal (HashSet<SyntaxTree> Trees, Dictionary<SyntaxTree, List<SyntaxTree>> Named, Dictionary<SyntaxTree, string> Kept, HashSet<(SyntaxTree Reader, SyntaxTree Tree)> ByName) Unnamed(IReadOnlyList<SyntaxTree> trees, IReadOnlySet<SyntaxTree> candidates, IReadOnlySet<SyntaxTree>? report = null, Func<SyntaxTree, SyntaxTree, bool>? sees = null, Func<SyntaxTree, string>? scope = null)
    {
        sees ??= (_, _) => true;
        UnitsReused = false;
        var read = trees.AsParallel().AsOrdered().Select(t => (Tree: t, Read: treeReads.GetValue(t, ReadTree)))
            .Select(t => (Tree: t.Tree, Root: t.Read.Root, Names: t.Read.Names, Exposed: t.Read.Exposed, Namespaces: t.Read.Namespaces, Read: t.Read)).ToList();
        // The trees that hold a part of a type split across trees (#1261): a warm process reads every declaration again when one changes, so none is reported.
        var split = partsOf.Values.Where(v => v.Select(n => n.SyntaxTree).Distinct().Skip(1).Any()).SelectMany(v => v.Select(n => n.SyntaxTree)).ToHashSet();
        // The key of all the step reads, when each tree has a path of its own: equal keys give equal results, so the last one is reused (#1282).
        var paths = read.Select(r => PathOf(r.Tree)).ToList();
        var key = scope is null || paths.Any(p => p is null) || paths.Distinct().Count() != paths.Count ? null
            : Convert.ToHexStringLower(SHA256.HashData(Utf8(string.Join('\n', read.Select((r, i) => $"{paths[i]}\t{r.Read.Key}\t{candidates.Contains(r.Tree)}\t{split.Contains(r.Tree)}\t{scope(r.Tree)}")))));
        if (key is not null && lastUnits is { } last && last.Key == key)
        {
            UnitsReused = true;
            var byPath = read.Select((r, i) => (Path: paths[i]!, Tree: r.Tree)).ToDictionary(x => x.Path, x => x.Tree);
            return (last.Trees.Select(p => byPath[p]).ToHashSet(),
                last.Named.ToDictionary(n => byPath[n.Key], n => n.Value.Select(p => byPath[p]).ToList()),
                last.Kept.Where(k => report?.Contains(byPath[k.Key]) == true).ToDictionary(k => byPath[k.Key], k => k.Value),
                last.ByName.Select(p => (byPath[p.Item1], byPath[p.Item2])).ToHashSet());
        }
        // With a key, why each candidate stays in is kept for every candidate, since the next index reads again other trees.
        bool Reports(SyntaxTree t) => key is not null || report?.Contains(t) == true;
        // Each key, with the one tree that writes it, or null when several do.
        Dictionary<string, SyntaxTree?> names = [], exposed = [], namespaces = [];
        static void Note(Dictionary<string, SyntaxTree?> seen, IEnumerable<string> keys, SyntaxTree tree) { foreach (var k in keys) seen[k] = seen.TryGetValue(k, out var by) && by != tree ? null : tree; }
        bool Elsewhere(Dictionary<string, SyntaxTree?> seen, string key, SyntaxTree tree) => seen.TryGetValue(key, out var by) && by != tree;
        foreach (var r in read) { Note(names, r.Names, r.Tree); Note(exposed, r.Exposed, r.Tree); Note(namespaces, r.Namespaces, r.Tree); }
        var left = new HashSet<SyntaxTree>();
        var kept = new Dictionary<SyntaxTree, string>();
        // Each name a tree left out declares that other trees write, with the trees that declare it.
        var declaring = new Dictionary<string, List<SyntaxTree>>(StringComparer.Ordinal);
        // What a global using imports as a whole, with the trees it is in, in order (#1269): the namespace a plain one imports, by its full
        // name, and each type a `using static` or an alias names, by its own name (not a namespace or type that qualifies it).
        var global = new Dictionary<string, List<SyntaxTree>>(StringComparer.Ordinal);
        foreach (var r in read)
            foreach (var u in r.Root.Usings.Where(u => u.GlobalKeyword.IsKind(SyntaxKind.GlobalKeyword)))
                foreach (var k in Imported(u)) (global.TryGetValue(k, out var by) ? by : global[k] = []).Add(r.Tree);
        ILookup<string, (SyntaxTree Tree, string Type, string? Member, bool Header, bool Pattern)>? writers = null;
        ILookup<string, SyntaxTree>? byName = null;
        // Each tree left out whose names another tree writes outside a body, with the trees that can bind it through them.
        var reached = new List<(SyntaxTree Tree, List<SyntaxTree> Readers)>();
        // Each reader of a tree in it that reads only the members whose names it writes (#1290).
        var byNames = new HashSet<(SyntaxTree Reader, SyntaxTree Tree)>();
        foreach (var r in read)
        {
            if (!candidates.Contains(r.Tree)) continue;
            if (AmbientCause(r.Root) is { } cause)
            {
                if (Reports(r.Tree))
                    kept[r.Tree] = cause == "a syntax error" && files.TryGetValue(r.Tree, out var fe) && fe.Razor is not null
                        ? "its generated C# has errors without build evaluation, so other files may read it without writing a name"
                        : $"it holds {cause}, which other files read without writing a name";
                continue;
            }
            var written = WrittenTypes(r.Root).Concat(r.Namespaces.Where(ns => !Elsewhere(namespaces, ns, r.Tree)).Select(ns => ns[(ns.LastIndexOf('.') + 1)..])).Distinct().ToList();
            if (split.Contains(r.Tree)) continue;
            if (written.Any(w => Elsewhere(exposed, w, r.Tree)))
            {
                writers ??= Surfaces.Writers(trees);
                var tree = r.Tree;
                // The names are followed until more than ReachLimit other files that see the tree write one (#1281): each of those can bind
                // it, so it stays in as the bound on readers below keeps it, and keying every file it reaches would cost the square of the
                // solution (#1268). A bound on the names alone kept in a tree bound through a long chain of names written in one file.
                var binders = new HashSet<SyntaxTree>();
                HashSet<string> held = new(StringComparer.Ordinal);
                var via = new Dictionary<string, string>(StringComparer.Ordinal);
                var reach = Surfaces.Reach(written, writers, t => t == tree || sees(t, tree) && binders.Count <= ReachLimit && (binders.Add(t) || true), int.MaxValue, held, via)!;
                byName ??= read.SelectMany(x => x.Read.Bound.Select(n => (Name: n, Tree: x.Tree))).ToLookup(x => x.Name, x => x.Tree, StringComparer.Ordinal);
                // The member through which most files bind the tree, for the reason it stays in (#1290).
                string Via() => via.MaxBy(v => byName![v.Key].Count()) is { Value: { } m } ? $" via {m}" : "";
                if (binders.Count > ReachLimit)
                {
                    if (Reports(r.Tree)) kept[r.Tree] = reach.Count > ReachLimit ? $"a file binds it through more than {ReachLimit} names" : $"more than {ReachLimit} files can bind it{Via()}";
                    continue;
                }
                // A global using binds only in its own project, which must see the tree (#1269).
                if (reach.Concat(r.Namespaces.Where(ns => !Elsewhere(namespaces, ns, tree))).Select(n => (Name: n, By: global.GetValueOrDefault(n)?.FirstOrDefault(u => sees(u, tree))))
                    .FirstOrDefault(n => n.By is not null) is { By: { } by } hit)
                {
                    if (Reports(r.Tree)) kept[r.Tree] = $"{hit.Name} is named by a global using in {PathOf(by)}";
                    continue;
                }
                if (reach.FirstOrDefault(Surfaces.IsContextual) is { } c)
                {
                    if (Reports(r.Tree)) kept[r.Tree] = $"{c}, a contextual keyword, is a name a file binds it through";
                    continue;
                }
                // A namespace's declaration and a `using` that imports it bind no type or member (a `using` imports through its own unit, #844).
                // A file that writes only held names (a type that exposes the tree's through a member) reaches nothing of it without writing that
                // member's name, which is reached strongly (#1290).
                var readers = reach.Where(n => !held.Contains(n)).SelectMany(n => byName[n]).Distinct().Where(reader => reader != tree && sees(reader, tree)).Take(ReachLimit + 1).ToList();
                if (readers.Count > ReachLimit)
                {
                    if (Reports(r.Tree)) kept[r.Tree] = $"more than {ReachLimit} files can bind it{Via()}";
                    continue;
                }
                left.Add(r.Tree);
                reached.Add((r.Tree, readers));
                // A reader that declares a type whose header writes a reached name (one that derives from or implements the tree's) reads its
                // members without writing their names; any other reads only the members whose names it writes (#1290).
                foreach (var reader in readers)
                    if (!split.Contains(reader) && !Surfaces.Of(reader).Types.Any(x => x.Header.Overlaps(reach))) byNames.Add((reader, tree));
                continue;
            }
            left.Add(r.Tree);
            foreach (var w in written.Where(w => Elsewhere(names, w, r.Tree))) (declaring.TryGetValue(w, out var by) ? by : declaring[w] = []).Add(r.Tree);
        }
        var named = new Dictionary<SyntaxTree, List<SyntaxTree>>();
        foreach (var (tree, readers) in reached)
            foreach (var reader in readers) (named.TryGetValue(reader, out var of) ? of : named[reader] = []).Add(tree);
        if (declaring.Count > 0)
            foreach (var r in read)
                foreach (var name in r.Names)
                    if (declaring.TryGetValue(name, out var by))
                        foreach (var d in by.Where(d => d != r.Tree)) (named.TryGetValue(r.Tree, out var of) ? of : named[r.Tree] = []).Add(d);
        if (key is not null)
        {
            lastUnits = (key, left.Select(t => PathOf(t)!).ToHashSet(StringComparer.Ordinal),
                named.ToDictionary(n => PathOf(n.Key)!, n => n.Value.Select(t => PathOf(t)!).ToList(), StringComparer.Ordinal),
                kept.ToDictionary(k => PathOf(k.Key)!, k => k.Value, StringComparer.Ordinal),
                byNames.Select(p => (PathOf(p.Reader)!, PathOf(p.Tree)!)).ToHashSet());
            kept = kept.Where(k => report?.Contains(k.Key) == true).ToDictionary(k => k.Key, k => k.Value);
        }
        return (left, named, kept, byNames);
    }

    /// <summary>
    /// What <see cref="Unnamed"/> reads of a tree: its identifiers, those a third file could reach, its namespaces, those a reader binds
    /// through, and a key over these with its declared types, global usings, ambient content and declaration surfaces (<see cref="Surfaces.Of"/>).
    /// </summary>
    private TreeRead ReadTree(SyntaxTree tree)
    {
        var root = (CompilationUnitSyntax)tree.GetRoot();
        // A .razor file names a component by its tag, which is no C# token (#881).
        var tags = RazorOf(tree)?.Tags.Select(g => g.Name.Split('.')[^1]).ToArray() ?? [];
        var names = root.DescendantTokens().Where(k => k.IsKind(SyntaxKind.IdentifierToken)).Select(k => k.ValueText).Concat(tags).ToHashSet();
        var exposed = root.DescendantTokens(n => !IsBody(n) && n is not UsingDirectiveSyntax { Alias: null, StaticKeyword.RawKind: 0 } && !(n.Parent is BaseNamespaceDeclarationSyntax ns && ns.Name == n))
            .Where(k => k.IsKind(SyntaxKind.IdentifierToken) && !Declares(k)).Select(k => k.ValueText).ToHashSet();
        var namespaces = root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax).OfType<BaseNamespaceDeclarationSyntax>().SelectMany(n => Prefixes(NamespaceOf(n))).ToHashSet();
        // A namespace's declaration and a `using` that imports it bind no type or member (a `using` imports through its own unit, #844).
        var bound = root.DescendantTokens(n => n is not UsingDirectiveSyntax { Alias: null, StaticKeyword.RawKind: 0 } && !(n.Parent is BaseNamespaceDeclarationSyntax ns && ns.Name == n))
            .Where(k => k.IsKind(SyntaxKind.IdentifierToken)).Select(k => k.ValueText).Concat(tags).Distinct().ToArray();
        var shape = Surfaces.Of(tree);
        var global = root.Usings.Where(u => u.GlobalKeyword.IsKind(SyntaxKind.GlobalKeyword)).SelectMany(Imported);
        static string Sorted(IEnumerable<string> s) => string.Join('\u0001', s.Order(StringComparer.Ordinal));
        var key = string.Join('\u0000', Sorted(names), Sorted(exposed), Sorted(namespaces), Sorted(bound), Sorted(WrittenTypes(root)), Sorted(global), AmbientCause(root) ?? "",
            RazorOf(tree) is null ? "" : "razor", Sorted(shape.Types.Select(t => $"{t.Name}\u0002{Sorted(t.Header)}")), Sorted(shape.Members.Select(m => $"{m.Name}\u0002{m.Type}\u0002{Sorted(m.Surface)}\u0002{m.Pattern}")));
        return new(root, names, exposed, namespaces, bound, Convert.ToHexStringLower(SHA256.HashData(Utf8(key))));
    }

    // The names of the types outside a type, with `[Route]` naming RouteAttribute.
    private static IEnumerable<string> WrittenTypes(CompilationUnitSyntax root) =>
        root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax).Where(n => n is BaseTypeDeclarationSyntax or DelegateDeclarationSyntax).SelectMany(type =>
        {
            var name = type is BaseTypeDeclarationSyntax t ? t.Identifier.ValueText : ((DelegateDeclarationSyntax)type).Identifier.ValueText;
            return name.EndsWith("Attribute", StringComparison.Ordinal) ? [name, name[..^"Attribute".Length]] : new[] { name };
        });

    // The name a member, variable or parameter declares binds nothing.
    private static bool Declares(SyntaxToken k) => k.Parent is MethodDeclarationSyntax or PropertyDeclarationSyntax or EventDeclarationSyntax or EnumMemberDeclarationSyntax or VariableDeclaratorSyntax or ParameterSyntax;
    private static string NamespaceOf(BaseNamespaceDeclarationSyntax n) => string.Join('.', n.AncestorsAndSelf().OfType<BaseNamespaceDeclarationSyntax>().Reverse().Select(x => string.Join('.', x.Name.DescendantTokens().Where(k => k.IsKind(SyntaxKind.IdentifierToken)).Select(k => k.ValueText))));
    private static IEnumerable<string> Prefixes(string ns) => ns.Split('.').Select((_, i) => string.Join('.', ns.Split('.')[..(i + 1)]));
    private static IEnumerable<string> Imported(UsingDirectiveSyntax u) => u.Alias is null && u.StaticKeyword.RawKind == 0
        ? [string.Join('.', u.NamespaceOrType.DescendantTokens().Where(k => k.IsKind(SyntaxKind.IdentifierToken)).Select(k => k.ValueText))]
        : u.NamespaceOrType.DescendantNodesAndSelf(n => !Qualifies(n)).OfType<SimpleNameSyntax>().Where(n => !Qualifies(n)).Select(n => n.Identifier.ValueText);
    private static bool Qualifies(SyntaxNode n) => n.Parent is QualifiedNameSyntax q && q.Left == n || n.Parent is AliasQualifiedNameSyntax a && a.Alias == n;
    // What other files read without writing a name, the first of: a syntax error, an assembly attribute (a view's generated one), an extern alias, a global using, a top-level statement, an extension method (#1263).
    private static string? AmbientCause(CompilationUnitSyntax root) =>
        root.ContainsDiagnostics ? "a syntax error"
        : root.AttributeLists.Count > 0 ? "an assembly attribute"
        : root.Externs.Count > 0 ? "an extern alias"
        : root.Usings.Any(u => u.GlobalKeyword.IsKind(SyntaxKind.GlobalKeyword)) ? "a global using"
        : root.Members.Any(m => m is GlobalStatementSyntax) ? "a top-level statement"
        : root.DescendantNodes(n => !IsBody(n)).Any(n => n.IsKind(SyntaxKind.ExtensionBlockDeclaration) || n is ParameterSyntax p && p.Modifiers.Any(SyntaxKind.ThisKeyword)) ? "an extension method"
        : null;

    /// <summary>
    /// The IDs of the partial types each tree has a part of. A file linked into several projects takes them from the first, which the
    /// projects that only link it need not reference, so they are an input of their own.
    /// </summary>
    internal ILookup<SyntaxTree, string> PartIds() =>
        partsOf.Where(p => p.Value.Count > 1).SelectMany(p => p.Value.Select(n => (n.SyntaxTree, Id: p.Key))).OrderBy(p => p.Id, StringComparer.Ordinal).ToLookup(p => p.SyntaxTree, p => p.Id);

    public string? PathOf(SyntaxTree tree) => files.TryGetValue(tree, out var f) ? f.Path : null;

    public FactRange RangeOf(SyntaxTree tree, TextSpan span)
    {
        var f = files[tree];
        if (f.Razor is { } razor)
        {
            var (from, to) = (razor.Tree.Map[span.Start], razor.Tree.Map[span.End]);
            // Text the generator added stands for a place, not for characters: a fact about it (the base class a component has) is cited at the character there.
            if (f.ByteAt[span.End] <= f.ByteAt[span.Start] && razor.OrigByte.Length > 1)
            {
                var at = Math.Min(from, razor.OrigByte.Length - 2);
                return new FactRange(razor.OrigByte[at], razor.OrigByte[at + 1], razor.OrigLine[at], razor.OrigLine[at]);
            }
            return new FactRange(f.ByteAt[span.Start], Math.Max(f.ByteAt[span.Start], f.ByteAt[span.End]), razor.OrigLine[from], Math.Max(razor.OrigLine[from], Math.Min(razor.OrigLine[to], f.LineCount)));
        }
        var lines = tree.GetLineSpan(span);
        return new FactRange(f.ByteAt[span.Start], f.ByteAt[span.End], lines.StartLinePosition.Line + 1, lines.EndLinePosition.Line + 1);
    }

    /// <summary>The local ID for a symbol declared in an indexed file: partial parts, reduced extension forms, and constructed generics map to their definitions.</summary>
    public string? LocalIdOf(ISymbol symbol)
    {
        var s = symbol switch
        {
            IMethodSymbol m => (ISymbol)((m.ReducedFrom ?? m).OriginalDefinition is var d && d.PartialImplementationPart is { } impl ? impl : d),
            _ => symbol.OriginalDefinition,
        };
        if (bySymbol.TryGetValue(s, out var id)) return id;
        // A file linked into several projects yields one symbol per compilation; its declaring syntax is shared.
        foreach (var r in s.DeclaringSyntaxReferences)
            if (byNode.TryGetValue(r.GetSyntax(), out var byDeclaration)) return byDeclaration;
        if (s is IMethodSymbol { MethodKind: MethodKind.Constructor, IsImplicitlyDeclared: true } ctor) return LocalIdOf(ctor.ContainingType);
        return null;
    }

    private (Dictionary<string, List<FactSymbol>> Properties, Dictionary<string, List<FactSymbol>> Types, Dictionary<string, List<FactSymbol>> Methods)? lookups;

    /// <summary>
    /// The methods a call `x.Property.Method(...)` can reach when `x` does not bind (a lambda parameter whose delegate comes from a package
    /// that is not loaded): the declared type of every property named Property, then that type's methods named Method that take this many
    /// arguments, across every indexed project. At most <paramref name="cap"/> targets, else none: a name this common says nothing.
    /// shortcut: a field, a method a base class declares, and a default or named argument are not followed; add them when a parity check shows one.
    /// </summary>
    internal IReadOnlyList<string> MethodsThroughProperty(string property, string method, int arguments, int cap)
    {
        lock (files) lookups ??= Build();
        var targets = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var p in lookups.Value.Properties.GetValueOrDefault(property) ?? [])
        {
            if (p.Signature is not { } signature || !signature.EndsWith(" " + property, StringComparison.Ordinal)) continue;
            var written = signature[..^(property.Length + 1)].Trim().TrimEnd('?');
            var generic = written.IndexOf('<');
            if (generic >= 0) written = written[..generic];
            written = written[(written.LastIndexOf('.') + 1)..];
            foreach (var type in lookups.Value.Types.GetValueOrDefault(written) ?? [])
                foreach (var m in lookups.Value.Methods.GetValueOrDefault($"{type.QualifiedName}.{method}") ?? [])
                    if (TakesArguments(m.Signature, arguments)) targets.Add(m.LocalId);
            if (targets.Count > cap) return [];
        }
        return targets.ToList();

        static bool TakesArguments(string? signature, int arguments)
        {
            if (signature is null) return false;
            var open = signature.IndexOf('(');
            var list = signature[(open + 1)..signature.LastIndexOf(')')];
            if (list.Trim().Length == 0) return arguments == 0;
            var depth = 0;
            var count = 1;
            foreach (var c in list)
            {
                if (c is '<' or '(' or '[') depth++;
                else if (c is '>' or ')' or ']') depth--;
                else if (c == ',' && depth == 0) count++;
            }
            return count == arguments || (list.Contains("params ", StringComparison.Ordinal) && arguments >= count - 1);
        }
    }

    private (Dictionary<string, List<FactSymbol>>, Dictionary<string, List<FactSymbol>>, Dictionary<string, List<FactSymbol>>) Build()
    {
        Dictionary<string, List<FactSymbol>> properties = [], types = [], methods = [];
        foreach (var s in symbolsByPath.Values.SelectMany(l => l))
        {
            var (into, key) = s.Kind switch { "property" => (properties, s.Name), "class" or "struct" or "interface" => (types, s.Name), "method" => (methods, s.QualifiedName), _ => (null, "") };
            if (into is null) continue;
            if (!into.TryGetValue(key, out var list)) into[key] = list = [];
            list.Add(s);
        }
        return (properties, types, methods);
    }

    public string? OwnerOf(SyntaxNode node)
    {
        for (var n = node.Parent; n is not null; n = n.Parent)
            if (byNode.TryGetValue(n, out var id)) return id;
        return null;
    }

    /// <summary>Registers the module symbol of a file and every declaration in it.</summary>
    public void IndexDeclarations(SemanticModel? model, SyntaxTree tree)
    {
        if (!indexed.Add(tree)) return;
        namespaceImports.Clear();
        lookups = null;
        var path = files[tree].Path;
        var list = symbolsByPath.TryGetValue(path, out var existing) ? existing : symbolsByPath[path] = [];
        var root = tree.GetRoot();
        var f = files[tree];
        if (root.FullSpan.Length > 0 && !moduleByPath.ContainsKey(path))
        {
            var r = new FactRange(f.Bom, f.ByteAt[root.FullSpan.End], 1, f.LineCount);
            var moduleQn = Path.ChangeExtension(path, null);
            var moduleId = $"{path}#module#{moduleQn}#0";
            if (r.EndByte > r.StartByte)
            {
                pathById[moduleId] = path;
                list.Add(new FactSymbol(moduleId, path, "module", Path.GetFileName(path), moduleQn, r, null));
                byNode[root] = moduleId;
                moduleByPath[path] = moduleId;
            }
        }
        foreach (var node in root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax or TypeDeclarationSyntax or EnumDeclarationSyntax))
        {
            var (kind, declared) = node switch
            {
                RecordDeclarationSyntax r => (r.ClassOrStructKeyword.IsKind(SyntaxKind.StructKeyword) ? "struct" : "class", true),
                ClassDeclarationSyntax => ("class", true),
                StructDeclarationSyntax => ("struct", true),
                InterfaceDeclarationSyntax => ("interface", true),
                EnumDeclarationSyntax => ("enum", true),
                EnumMemberDeclarationSyntax => ("field", true),
                DelegateDeclarationSyntax => ("type_alias", true),
                MethodDeclarationSyntax => ("method", true),
                ConstructorDeclarationSyntax => ("constructor", true),
                PropertyDeclarationSyntax or IndexerDeclarationSyntax => ("property", true),
                _ => ("", false),
            };
            // The method that holds a .razor file's markup is not one the file declares (#881).
            if (declared && !(f.Razor is not null && node is MethodDeclarationSyntax { Identifier.ValueText: "__Render" })) Register(model, tree, node, kind, node, list, path);
            else if (node is FieldDeclarationSyntax field)
                foreach (var v in field.Declaration.Variables) Register(model, tree, v, "field", field, list, path);
        }
        GiveTestRoles(root, list);
        // Every symbol of a file in a test project is test code (FR11380).
        if (testTrees.Contains(tree))
            for (var i = 0; i < list.Count; i++) if (list[i].Roles is null) list[i] = list[i] with { Roles = ["test_support"] };
    }

    /// <summary>
    /// Readies an index a warm process kept (#1194) for one whose trees are <paramref name="current"/>: the files and declarations of a tree
    /// that is gone (a changed, deleted or Razor file) are dropped, so <see cref="IndexDeclarations"/> reads only the trees it has not read.
    /// A file's declarations read only its own tree, but the parts of a type declared in several files meet in one, so when a dropped or
    /// new tree holds such a type every declaration is read again. Symbols of the last index's compilations are let go: a lookup goes
    /// through the declaring syntax, which the kept trees share. Returns how many trees keep their declarations.
    /// </summary>
    /// <summary>Why the last <see cref="Keep"/> read every declaration again, or null when it did not.</summary>
    internal string? FullRead { get; private set; }

    internal int Keep(IReadOnlySet<SyntaxTree> current, Func<SyntaxTree, SemanticModel> model)
    {
        var gone = files.Keys.Where(t => !current.Contains(t)).ToList();
        // What forces every declaration to be read again, for the debug log (#1198): a tree that goes or comes, and the split type it holds part of.
        FullRead = indexed.Count == 0 ? "a new warm process reads every file" : gone.Select(t => partsOf.FirstOrDefault(p => p.Value.Count > 1 && p.Value.Any(n => n.SyntaxTree == t)) is { Value: not null } p ? $"{files[t].Path} holds part of {p.Key}" : null)
            .Concat(current.Where(t => !indexed.Contains(t)).Select(t => t.GetRoot().DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax or TypeDeclarationSyntax)
                .OfType<BaseTypeDeclarationSyntax>().Select(d => model(t).GetDeclaredSymbol(d)).FirstOrDefault(s => s is { DeclaringSyntaxReferences.Length: > 1 }) is { } s ? $"{PathOf(t) ?? t.FilePath} holds part of {s.ToDisplayString()}" : null))
            .FirstOrDefault(r => r is not null);
        var shared = FullRead is not null;
        var gonePaths = gone.Select(t => files[t].Path).ToHashSet();
        foreach (var t in gone) files.Remove(t);
        bySymbol.Clear(); namespaceImports.Clear(); lookups = null;
        if (shared)
        {
            byNode.Clear(); symbolsByPath.Clear(); moduleByPath.Clear(); indexed.Clear(); pathById.Clear(); idsMade.Clear(); partsOf.Clear(); testTrees.Clear();
            return 0;
        }
        foreach (var t in gone) { indexed.Remove(t); testTrees.Remove(t); }
        foreach (var n in byNode.Keys.Where(n => !files.ContainsKey(n.SyntaxTree)).ToList()) byNode.Remove(n);
        // A changed file keeps its path: what its old tree declared goes, and its new tree is read as a new file.
        foreach (var path in gonePaths)
        {
            foreach (var s in symbolsByPath.GetValueOrDefault(path) ?? []) { pathById.Remove(s.LocalId); partsOf.Remove(s.LocalId); idsMade.Remove(s.LocalId[..s.LocalId.LastIndexOf('#')]); }
            symbolsByPath.Remove(path); moduleByPath.Remove(path);
        }
        return indexed.Count;
    }

    private readonly HashSet<SyntaxTree> testTrees = [];
    /// <summary>Marks a file as part of a test project; call before <see cref="IndexDeclarations"/>.</summary>
    public void MarkTestProject(SyntaxTree tree)
    {
        // A file the query side already takes for test code by its path keeps its old reading, so its unmarked methods stay test entries.
        if (PathOf(tree) is { } path && !TestByPath(path)) testTrees.Add(tree);
    }

    // The query side's isTestPath for C# (packages/proofmesh/src/query/tests.ts TEST_PATH and TEST_PROJECT): keep the two in step.
    private static readonly System.Text.RegularExpressions.Regex TestFile = new(@"(^|/)(tests?|__tests__|specs?)/|Tests?\.cs$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
    private static readonly System.Text.RegularExpressions.Regex TestProjectName = new(@"(^|\.)(Tests?|UnitTests|IntegrationTests|Specs?)(\.|$)|UnitTests$|Tests$");
    private static bool TestByPath(string path) => TestFile.IsMatch(path) || path.Split('/')[..^1].Any(TestProjectName.IsMatch);

    /// <summary>The attributes that mark a test method: xUnit, NUnit and MSTest. Matched by name as written, under any namespace, with or without the Attribute suffix.</summary>
    private static readonly HashSet<string> TestAttributes = ["Fact", "Theory", "Test", "TestCase", "TestCaseSource", "TestMethod", "DataTestMethod"];

    private static bool IsTestMethod(MethodDeclarationSyntax method) => method.AttributeLists.SelectMany(l => l.Attributes).Any(a =>
    {
        var written = a.Name.ToString();
        var name = written[(written.LastIndexOf('.') + 1)..];
        return TestAttributes.Contains(name.EndsWith("Attribute") ? name[..^"Attribute".Length] : name);
    });

    /// <summary>A test method is an entry point (role test); its type, and every other member of that type, is test support (FR192, FR193).</summary>
    private void GiveTestRoles(SyntaxNode root, List<FactSymbol> list)
    {
        var roles = new Dictionary<string, string[]>();
        foreach (var type in root.DescendantNodes().OfType<TypeDeclarationSyntax>())
        {
            if (!type.Members.OfType<MethodDeclarationSyntax>().Any(IsTestMethod)) continue;
            if (byNode.TryGetValue(type, out var typeId)) roles.TryAdd(typeId, ["test_support"]);
            foreach (var member in type.Members)
            {
                var entry = member is MethodDeclarationSyntax m && IsTestMethod(m);
                IEnumerable<SyntaxNode> declared = member is FieldDeclarationSyntax f ? f.Declaration.Variables : [member];
                foreach (var node in declared)
                    if (byNode.TryGetValue(node, out var id)) { if (entry) roles[id] = ["test"]; else roles.TryAdd(id, ["test_support"]); }
            }
        }
        for (var i = 0; i < list.Count; i++)
            if (roles.TryGetValue(list[i].LocalId, out var r)) list[i] = list[i] with { Roles = r };
    }

    private void Register(SemanticModel? model, SyntaxTree tree, SyntaxNode declNode, string kind, SyntaxNode rangeNode, List<FactSymbol> list, string path)
    {
        var symbol = model?.GetDeclaredSymbol(declNode);
        // The parts of a partial type are one symbol (#530): a later part maps to the first, so uses and members meet in one place.
        // The symbol sits at the part with the header (a primary constructor, a base list), whichever part is read first (#708).
        if (symbol is INamedTypeSymbol && bySymbol.TryGetValue(symbol, out var firstPart))
        {
            var parts = partsOf[firstPart];
            if (Header(declNode) > Header(parts[0]))
            {
                var from = pathById[firstPart];
                var moved = symbolsByPath[from].Single(f => f.LocalId == firstPart);
                var at = RangeOf(tree, rangeNode.Span);
                var newId = NewId(path, kind, moved.QualifiedName);
                symbolsByPath[from].Remove(moved);
                list.Add(moved with { LocalId = newId, Path = path, Range = at });
                pathById.Remove(firstPart);
                pathById[newId] = path;
                bySymbol[symbol] = newId;
                foreach (var part in parts) byNode[part] = newId;
                partsOf[newId] = parts;
                partsOf.Remove(firstPart);
                parts.Insert(0, declNode);
                firstPart = newId;
            }
            else parts.Add(declNode);
            byNode[declNode] = firstPart;
            return;
        }
        var name = symbol is IMethodSymbol { MethodKind: MethodKind.Constructor } ctor ? ctor.ContainingType.Name : symbol?.Name ?? NameOf(declNode);
        var qualified = symbol is null ? name : Qualified(symbol);
        var range = RangeOf(tree, rangeNode.Span);
        var id = NewId(path, kind, qualified);
        string? signature = symbol is IMethodSymbol or IPropertySymbol ? SignatureOf(symbol, declNode) : null;
        pathById[id] = path;
        list.Add(new FactSymbol(id, path, kind, name, qualified, range, signature));
        byNode[declNode] = id;
        if (rangeNode != declNode) byNode.TryAdd(rangeNode, id);
        if (symbol is not null) bySymbol.TryAdd(symbol, id);
        if (symbol is INamedTypeSymbol) partsOf[id] = [declNode];
    }

    private readonly Dictionary<string, int> idsMade = [];

    /// <summary>A local ID: the declarations of one file that share a kind and name are numbered in source order, so an edit that only moves them keeps the facts of the files that name them (#723).</summary>
    private string NewId(string path, string kind, string qualified)
    {
        var stem = $"{path}#{kind}#{qualified}";
        var n = idsMade.GetValueOrDefault(stem);
        idsMade[stem] = n + 1;
        return $"{stem}#{n}";
    }

    /// <summary>The declaration nodes of each type, the one it is located at first: the parts of a partial type, a later one that has the header taking the lead.</summary>
    private readonly Dictionary<string, List<SyntaxNode>> partsOf = [];

    /// <summary>How much of a type's header a declaration writes: a primary constructor and a base list are only ever in one part, or repeated in each.</summary>
    private static int Header(SyntaxNode node) => node is TypeDeclarationSyntax t ? (t.ParameterList is null ? 0 : 2) + (t.BaseList is null ? 0 : 1) : 0;

    /// <summary>The signature as the source writes it (an alias stays an alias; defaults and attributes are dropped), or Roslyn's display when the syntax has no type text.</summary>
    private static string SignatureOf(ISymbol symbol, SyntaxNode declNode)
    {
        static string Text(SyntaxNode n) => System.Text.RegularExpressions.Regex.Replace(n.WithoutTrivia().ToFullString(), @"\s+", " ").Trim();
        static string Params(BaseParameterListSyntax list) => string.Join(", ", list.Parameters.Select(p => string.Join(" ", p.Modifiers.Select(m => m.Text).Concat(p.Type is null ? [] : [Text(p.Type)]).Append(p.Identifier.Text))));
        return declNode switch
        {
            PropertyDeclarationSyntax p => $"{Text(p.Type)} {p.Identifier.Text}",
            IndexerDeclarationSyntax i => $"{Text(i.Type)} this[{Params(i.ParameterList)}]",
            MethodDeclarationSyntax m => $"{Text(m.ReturnType)} {m.Identifier.Text}{(m.TypeParameterList is null ? "" : Text(m.TypeParameterList))}({Params(m.ParameterList)})",
            ConstructorDeclarationSyntax c => $"{c.Identifier.Text}({Params(c.ParameterList)})",
            _ => symbol.ToDisplayString(SignatureFormat),
        };
    }

    private static readonly SymbolDisplayFormat QualifiedFormat = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters);

    private static readonly SymbolDisplayFormat SignatureFormat = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameOnly,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        memberOptions: SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeType,
        parameterOptions: SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes);

    public static string Qualified(ISymbol symbol) => symbol switch
    {
        INamedTypeSymbol t => t.ToDisplayString(QualifiedFormat),
        IMethodSymbol { MethodKind: MethodKind.Constructor } c => $"{c.ContainingType.ToDisplayString(QualifiedFormat)}.{c.ContainingType.Name}",
        _ when symbol.ContainingType is { } ct => $"{ct.ToDisplayString(QualifiedFormat)}.{symbol.Name}",
        _ => symbol.Name,
    };

    private static string NameOf(SyntaxNode node) => node switch
    {
        BaseTypeDeclarationSyntax t => t.Identifier.Text,
        MethodDeclarationSyntax m => m.Identifier.Text,
        PropertyDeclarationSyntax p => p.Identifier.Text,
        VariableDeclaratorSyntax v => v.Identifier.Text,
        _ => node.Kind().ToString(),
    };

    public static byte[] Utf8(string s) => Encoding.UTF8.GetBytes(s);
}
