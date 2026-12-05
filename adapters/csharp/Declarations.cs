using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using System.Xml;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// What a library's own metadata says of a member a call binds to (#885): the declared signature of each overload of the member's name and
/// the summary of its XML documentation, bounded in size. Read from the reference the compilation binds, never from the library's source.
/// </summary>
public static class Declarations
{
    public const int MaxOverloads = 8, MaxText = 400;

    private static readonly SymbolDisplayFormat Format = SymbolDisplayFormat.MinimallyQualifiedFormat
        .WithMemberOptions(SymbolDisplayMemberOptions.IncludeAccessibility | SymbolDisplayMemberOptions.IncludeModifiers | SymbolDisplayMemberOptions.IncludeType
            | SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeContainingType | SymbolDisplayMemberOptions.IncludeExplicitInterface | SymbolDisplayMemberOptions.IncludeConstantValue)
        .WithParameterOptions(SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName | SymbolDisplayParameterOptions.IncludeParamsRefOut | SymbolDisplayParameterOptions.IncludeOptionalBrackets | SymbolDisplayParameterOptions.IncludeDefaultValue)
        .WithKindOptions(SymbolDisplayKindOptions.IncludeTypeKeyword);

    private static readonly ConcurrentDictionary<string, FactExternal> Known = new(StringComparer.Ordinal);
    /// <summary>Forgets every external member read, so a warm process reads them as a cold one does (#1164).</summary>
    public static void Forget() => Known.Clear();

    /// <summary>The external reference to a member, with its declarations; the same answer for every use of the member, whichever overload it binds.</summary>
    public static FactExternal Of(ISymbol symbol, string module, string name) =>
        Known.GetOrAdd($"{module}\n{name}", _ => Read(symbol) is var (list, count) && list.Count > 0 ? new FactExternal(module, name, list, count > list.Count ? count : null) : new FactExternal(module, name));

    private static (List<FactDeclaration> List, int Count) Read(ISymbol symbol)
    {
        try
        {
            var original = symbol is IMethodSymbol { ReducedFrom: { } reduced } ? reduced : symbol.OriginalDefinition;
            // Overloads are the members of the type with the same name, constructors included, so the one external symbol that names them all lists them all.
            IEnumerable<ISymbol> group = original is IMethodSymbol { MethodKind: MethodKind.Constructor } && original.ContainingType is { } ctor ? ctor.InstanceConstructors
                : original is IMethodSymbol && original.ContainingType is { } type ? type.GetMembers(original.Name) : [original];
            var all = group.Where(s => s.DeclaredAccessibility is Accessibility.Public or Accessibility.Protected or Accessibility.ProtectedOrInternal).Select(Declaration)
                .DistinctBy(d => d.Signature, StringComparer.Ordinal).OrderBy(d => d.Signature, StringComparer.Ordinal).ToList();
            return (all.Take(MaxOverloads).ToList(), all.Count);
        }
        catch (Exception ex) when (ex is InvalidOperationException or XmlException or IOException)
        {
            return ([], 0);
        }
    }

    private static FactDeclaration Declaration(ISymbol s) => new(Cut(s.ToDisplayString(Format)), Summary(s.GetDocumentationCommentXml(expandIncludes: false)));

    private static string Cut(string text) => text.Length <= MaxText ? text : text[..(MaxText - 1)] + "…";

    /// <summary>The text of a member's summary on one line, a cref or parameter reference written as its name; null when the member has none.</summary>
    public static string? Summary(string? xml)
    {
        if (string.IsNullOrWhiteSpace(xml)) return null;
        var summary = XElement.Parse(xml).Descendants("summary").FirstOrDefault();
        if (summary is null) return null;
        var text = new StringBuilder();
        void Walk(XNode node)
        {
            switch (node)
            {
                case XText t: text.Append(t.Value); break;
                case XElement { Name.LocalName: "see" or "seealso" } e: text.Append(e.Attribute("langword")?.Value ?? Short(e.Attribute("cref")?.Value) ?? e.Attribute("href")?.Value ?? e.Value); break;
                case XElement { Name.LocalName: "paramref" or "typeparamref" } e: text.Append(e.Attribute("name")?.Value); break;
                case XElement e: foreach (var child in e.Nodes()) Walk(child); break;
            }
        }
        foreach (var child in summary.Nodes()) Walk(child);
        var one = string.Join(' ', text.ToString().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return one.Length == 0 ? null : Cut(one);
    }

    /// <summary>`T:System.String` or `M:System.String.Join(System.String,System.String[])` as `String` or `Join`.</summary>
    private static string? Short(string? cref)
    {
        if (cref is null) return null;
        var name = cref.Length > 2 && cref[1] == ':' ? cref[2..] : cref;
        var paren = name.IndexOf('(');
        if (paren >= 0) name = name[..paren];
        return name[(name.LastIndexOf('.') + 1)..];
    }

    /// <summary>A reference to a library file, with the documentation beside it (the XML file a package or reference pack ships) read when a summary is first asked for.</summary>
    public static MetadataReference Reference(string dll)
    {
        var xml = System.IO.Path.ChangeExtension(dll, ".xml");
        return MetadataReference.CreateFromFile(dll, documentation: File.Exists(xml) ? new SiblingXml(xml) : null);
    }

    private sealed class SiblingXml : DocumentationProvider
    {
        private readonly string path;
        private readonly Lazy<Dictionary<string, string>> members;

        public SiblingXml(string path) { this.path = path; members = new(() => Load(path)); }

        protected override string? GetDocumentationForSymbol(string documentationMemberID, CultureInfo preferredCulture, CancellationToken cancellationToken = default) =>
            members.Value.GetValueOrDefault(documentationMemberID);

        public override bool Equals(object? obj) => obj is SiblingXml other && other.path == path;
        public override int GetHashCode() => path.GetHashCode(StringComparison.Ordinal);

        private static Dictionary<string, string> Load(string path)
        {
            var found = new Dictionary<string, string>(StringComparer.Ordinal);
            try
            {
                using var reader = XmlReader.Create(path, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null });
                reader.MoveToContent();
                reader.Read();
                while (!reader.EOF)
                {
                    if (reader is { NodeType: XmlNodeType.Element, Name: "member" } && reader.GetAttribute("name") is { } id) found[id] = reader.ReadOuterXml();
                    else reader.Read();
                }
            }
            catch (Exception ex) when (ex is XmlException or IOException) { /* the members read so far stand: a damaged file gives fewer summaries, not an error */ }
            return found;
        }
    }
}
