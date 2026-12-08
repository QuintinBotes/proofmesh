using System.Text;

namespace Proofmesh.Adapter.CSharp;

/// <summary>A component tag `&lt;Name ...&gt;` of a .razor file: where its name is written, as UTF-16 indexes of the file's text.</summary>
public sealed record RazorTag(string Name, int Start, int End);

/// <summary>
/// The C# a .razor or .cshtml file stands for, written without running the Razor source generator (#881): the file's C# (blocks, directives'
/// types, expressions, event handlers) kept as it is, in a class the file's name and directives give, so the compiler binds it as it binds any
/// other file. Every character of it stands for a character of the file (<see cref="Map"/>), which is how a fact is cited at the .razor line.
/// </summary>
public sealed class RazorTree
{
    public required string Code { get; init; }
    /// <summary>For each character of <see cref="Code"/>, and one past the end, the index of the file's text it stands for. Text the generator adds stands for the place it was added.</summary>
    public required int[] Map { get; init; }
    /// <summary>Offset in <see cref="Code"/> just inside the class's braces: where a tag's name is looked up.</summary>
    public int ClassBody { get; init; }
    public List<RazorTag> Tags { get; } = [];
    /// <summary>The `@inject` properties, as spans of <see cref="Code"/>.</summary>
    public List<(int Start, int Length)> Injects { get; } = [];
    /// <summary>Lines of <see cref="Code"/> that come from an imports file, not from this one: no fact is cited at them.</summary>
    public List<(int Start, int Length)> Inherited { get; } = [];
    /// <summary>What the generator could not read, one line each: the file's answers are partial for these.</summary>
    public List<(string Why, int At)> Gaps { get; } = [];
}

/// <summary>
/// The subset of Razor read without the source generator: `@code` and `@functions` members, `@{ }` blocks, `@if`, `@foreach` and the other
/// statements with their markup, `@expr` and `@(expr)` in markup and in attribute values, the value of a directive attribute (`@onclick="Save"`),
/// `@using`, `@inject`, `@model`, `@inherits`, `@implements`, `@namespace`, `@layout`, `@attribute`, `@typeparam` and `@page`, `@section`, and a
/// capitalised tag as a component. shortcut: the value of a component parameter is read as C# only when it begins with `@` (the generator
/// knows the parameter's type; this does not), tag helpers and `@helper` are not read, and an imports file lends only its `@using` lines.
/// </summary>
public static class Razor
{
    public static bool IsRazor(string path) => path.EndsWith(".razor", StringComparison.OrdinalIgnoreCase) || path.EndsWith(".cshtml", StringComparison.OrdinalIgnoreCase);
    public static bool IsImports(string path) => System.IO.Path.GetFileName(path) is var n && (string.Equals(n, "_Imports.razor", StringComparison.OrdinalIgnoreCase) || string.Equals(n, "_ViewImports.cshtml", StringComparison.OrdinalIgnoreCase));

    /// <summary>The `@using` lines of an imports file.</summary>
    public static IReadOnlyList<string> UsingLines(string text)
    {
        var lines = new List<string>();
        foreach (var line in text.Split('\n'))
            if (line.TrimStart() is var l && l.StartsWith("@using ", StringComparison.Ordinal) && l["@using ".Length..].Trim() is { Length: > 0 } rest && !rest.StartsWith('(')) lines.Add(rest);
        return lines;
    }

    /// <param name="relative">The file's path from its project's directory.</param>
    public static RazorTree Generate(string relative, string text, string rootNamespace, IReadOnlyList<string> inheritedUsings)
    {
        var cshtml = relative.EndsWith(".cshtml", StringComparison.OrdinalIgnoreCase);
        var scanner = new Scanner(text, component: !cshtml, cshtml);
        // An imports file, and a file with nothing in it, declare no class.
        var imports = IsImports(relative) || text.AsSpan().Trim().IsEmpty;
        scanner.Run();
        var d = scanner.D;
        var head = new Out();
        var all = new Out();
        var inherited = new List<(int, int)>();
        var directory = System.IO.Path.GetDirectoryName(relative)?.Replace('\\', '/') ?? "";
        var @namespace = d.Namespace ?? (cshtml && !d.Page ? "AspNetCoreGeneratedDocument" : string.Join('.', rootNamespace.Split('.').Concat(directory.Split('/', StringSplitOptions.RemoveEmptyEntries)).Select(Identifier)));
        if (!imports) head.Ins($"namespace {string.Join('.', @namespace.Split('.').Select(Identifier))};\n", 0);
        foreach (var u in inheritedUsings)
        {
            var at = head.Length;
            head.Ins($"using {u};\n", 0);
            inherited.Add((at, head.Length - at));
        }
        head.Add(scanner.Usings);
        var classBody = -1;
        if (!imports)
        {
            // A routable component or page: a marker the page rule reads, with the route as the file writes it (a component) or as its path and template make it (a Razor Page).
            foreach (var (s, e, at) in d.Pages)
            {
                if (!cshtml && s == e) continue;
                head.Ins("[global::Proofmesh.RazorPage(", 0);
                if (cshtml) head.Ins(PageRoute(relative, text[s..e]), at); else head.Slice(text, s, e);
                head.Ins(")]\n", at);
            }
            if (d.Layout is var (ls, le)) { head.Ins("[global::Microsoft.AspNetCore.Components.LayoutAttribute(typeof(", 0); head.Slice(text, ls, le); head.Ins("))]\n", le); }
            foreach (var (s, e) in d.Attributes) { head.Slice(text, s, e); head.Ins("\n", e); }
            var name = cshtml ? Identifier(System.IO.Path.ChangeExtension(relative, null).Replace('/', '_').Replace('\\', '_')) : Identifier(System.IO.Path.GetFileNameWithoutExtension(relative));
            head.Ins($"public partial class {name}", 0);
            if (d.TypeParams.Count > 0)
            {
                head.Ins("<", 0);
                for (var k = 0; k < d.TypeParams.Count; k++)
                {
                    var (s, e) = d.TypeParams[k];
                    var n = s; while (n < e && !char.IsWhiteSpace(text[n])) n++;
                    if (k > 0) head.Ins(", ", s);
                    head.Slice(text, s, n);
                }
                head.Ins(">", 0);
            }
            head.Ins(" : ", 0);
            if (d.Inherits is var (hs, he)) head.Slice(text, hs, he);
            else if (!cshtml) head.Ins("global::Microsoft.AspNetCore.Components.ComponentBase", 0);
            else if (d.Page) head.Ins("global::Microsoft.AspNetCore.Mvc.RazorPages.Page", 0);
            else if (d.Model is var (ms, me)) { head.Ins("global::Microsoft.AspNetCore.Mvc.Razor.RazorPage<", 0); head.Slice(text, ms, me); head.Ins(">", me); }
            else head.Ins("global::Microsoft.AspNetCore.Mvc.Razor.RazorPage<dynamic>", 0);
            foreach (var (s, e) in d.Implements) { head.Ins(", ", s); head.Slice(text, s, e); }
            foreach (var (s, e) in d.TypeParams)
            {
                var n = s; while (n < e && !char.IsWhiteSpace(text[n])) n++;
                while (n < e && char.IsWhiteSpace(text[n])) n++;
                if (n < e) { head.Ins(" ", n); head.Slice(text, n, e); }
            }
            head.Ins("\n{\n", 0);
            classBody = head.Length;
            if (d.Page && d.Model is var (ps, pe)) { head.Ins("public ", ps); head.Slice(text, ps, pe); head.Ins(" Model => default!;\n", pe); }
        }
        all.Add(head);
        var membersAt = all.Length;
        if (!imports)
        {
            all.Add(scanner.Members);
            all.Ins("private async global::System.Threading.Tasks.Task __Render()\n{\n", text.Length);
            all.Add(scanner.Render);
            all.Ins("}\n}\n", text.Length);
        }
        all.Map.Add(text.Length);
        var result = new RazorTree { Code = all.Text.ToString(), Map = all.Map.ToArray(), ClassBody = Math.Max(classBody, 0) };
        result.Tags.AddRange(scanner.Tags);
        result.Gaps.AddRange(scanner.Gaps);
        result.Inherited.AddRange(inherited);
        foreach (var (s, l) in scanner.Injects) result.Injects.Add((membersAt + s, l));
        return result;
    }

    /// <summary>The route of a Razor Page, as a C# string literal: its path below Pages (without Index), then its `@page` template, which a leading slash makes the whole route.</summary>
    private static string PageRoute(string relative, string written)
    {
        var template = written.Trim().Trim('"');
        var path = System.IO.Path.ChangeExtension(relative, null)!.Replace('\\', '/');
        if (path.StartsWith("Pages/", StringComparison.OrdinalIgnoreCase)) path = path["Pages/".Length..];
        if (path.Equals("Index", StringComparison.OrdinalIgnoreCase)) path = "";
        else if (path.EndsWith("/Index", StringComparison.OrdinalIgnoreCase)) path = path[..^"/Index".Length];
        var route = template.StartsWith('/') ? template : template.Length > 0 ? $"/{path}/{template}" : $"/{path}";
        return "\"" + route.Replace("//", "/").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }

    private static string Identifier(string name)
    {
        var s = new string(name.Select(c => char.IsLetterOrDigit(c) || c == '_' ? c : '_').ToArray());
        return s.Length == 0 ? "_" : char.IsDigit(s[0]) ? "_" + s : s;
    }

    /// <summary>Generated text with, for each character, the index of the file's text it stands for.</summary>
    private sealed class Out
    {
        public readonly StringBuilder Text = new();
        public readonly List<int> Map = [];
        public int Length => Text.Length;
        public void Ins(string s, int anchor) { Text.Append(s); for (var k = 0; k < s.Length; k++) Map.Add(anchor); }
        public void Slice(string src, int start, int end) { Text.Append(src, start, end - start); for (var k = start; k < end; k++) Map.Add(k); }
        public void Add(Out o) { Text.Append(o.Text); Map.AddRange(o.Map); }
    }

    private sealed class Directives
    {
        public bool Page;
        public List<(int Start, int End, int At)> Pages = [];
        public string? Namespace;
        public (int, int)? Model, Inherits, Layout;
        public List<(int, int)> Implements = [], Attributes = [], TypeParams = [];
    }

    private enum Mode { Top, Element, Section, Line }

    private static readonly HashSet<string> Void = new(StringComparer.OrdinalIgnoreCase) { "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr" };
    private static readonly HashSet<string> Control = ["if", "foreach", "for", "while", "switch", "lock", "try", "do"];
    private static readonly HashSet<string> Directive = ["page", "using", "inject", "model", "inherits", "implements", "namespace", "layout", "attribute", "typeparam", "rendermode", "preservewhitespace", "addTagHelper", "removeTagHelper", "tagHelperPrefix"];

    private sealed class Scanner(string t, bool component, bool cshtml)
    {
        private int i;
        public readonly Out Members = new(), Render = new(), Usings = new();
        public readonly List<RazorTag> Tags = [];
        public readonly List<(int Start, int Length)> Injects = [];
        public readonly List<(string Why, int At)> Gaps = [];
        public readonly Directives D = new();

        public void Run() => Markup(Mode.Top);

        private void Gap(string why, int at) => Gaps.Add((why, at));
        private bool Starts(string s, int p) => string.CompareOrdinal(t, p, s, 0, s.Length) == 0;
        private int SkipWs(int p) { while (p < t.Length && char.IsWhiteSpace(t[p])) p++; return p; }
        private static bool IdentStart(char c) => char.IsLetter(c) || c == '_';
        private int IdentEnd(int p) { while (p < t.Length && (char.IsLetterOrDigit(t[p]) || t[p] == '_')) p++; return p; }
        private string Word(int p) => p < t.Length && IdentStart(t[p]) ? t[p..IdentEnd(p)] : "";

        // A string, character or comment starting at p: its end, else p.
        private int Literal(int p)
        {
            var c = t[p];
            if (c == '/' && p + 1 < t.Length && t[p + 1] == '/') { var e = t.IndexOf('\n', p); return e < 0 ? t.Length : e; }
            if (c == '/' && p + 1 < t.Length && t[p + 1] == '*') { var e = t.IndexOf("*/", p + 2, StringComparison.Ordinal); return e < 0 ? t.Length : e + 2; }
            if (c == '\'')
            {
                if (p + 1 < t.Length && t[p + 1] == '\\') { var e = p + 3 <= t.Length ? t.IndexOf('\'', p + 3) : -1; return e < 0 || e - p > 10 ? p : e + 1; }
                return p + 2 < t.Length && t[p + 2] == '\'' ? p + 3 : p;
            }
            if (c != '"') return p;
            if (Starts("\"\"\"", p))
            {
                var n = 0; while (p + n < t.Length && t[p + n] == '"') n++;
                var e = t.IndexOf(new string('"', n), p + n, StringComparison.Ordinal);
                return e < 0 ? t.Length : e + n;
            }
            var verbatim = (p > 0 && t[p - 1] == '@') || (p > 1 && t[p - 1] == '$' && t[p - 2] == '@');
            for (var q = p + 1; q < t.Length; q++)
            {
                if (verbatim) { if (t[q] == '"') { if (q + 1 < t.Length && t[q + 1] == '"') q++; else return q + 1; } }
                else if (t[q] == '\\') q++;
                else if (t[q] == '"') return q + 1;
                else if (t[q] == '\n') return q;
            }
            return t.Length;
        }

        /// <summary>The index of the bracket closing the one at p, past strings and comments, or -1.</summary>
        private int Match(int p)
        {
            var open = t[p];
            var close = open switch { '(' => ')', '[' => ']', _ => '}' };
            var depth = 0;
            for (var q = p; q < t.Length; q++)
            {
                var c = t[q];
                if (c is '"' or '\'' or '/') { var e = Literal(q); if (e > q) { q = e - 1; continue; } }
                if (c == open) depth++;
                else if (c == close && --depth == 0) return q;
            }
            return -1;
        }

        /// <summary>The end of the implicit expression that begins at p (after the `@`): an identifier with member accesses, calls and indexers, after an optional `await`.</summary>
        private int ImplicitEnd(int p)
        {
            if (Starts("await", p) && p + 5 < t.Length && char.IsWhiteSpace(t[p + 5])) p = SkipWs(p + 5);
            p = IdentEnd(p);
            while (p < t.Length)
            {
                if (t[p] == '.' && p + 1 < t.Length && IdentStart(t[p + 1])) { p = IdentEnd(p + 1); continue; }
                if (t[p] == '?' && p + 2 < t.Length && t[p + 1] == '.' && IdentStart(t[p + 2])) { p = IdentEnd(p + 2); continue; }
                var bracket = t[p] == '?' && p + 1 < t.Length && t[p + 1] == '[' ? p + 1 : p;
                if (t[bracket] is '(' or '[' && Match(bracket) is var m and >= 0) { p = m + 1; continue; }
                break;
            }
            return p;
        }

        private int values;

        /// <summary>An expression of the markup, as a statement the compiler binds. An attribute's may be a method group, which only a typed variable binds.</summary>
        private void Expression(int start, int end, bool attribute = false)
        {
            if (t.AsSpan(start, end - start).Trim().IsEmpty) return;
            Render.Ins(attribute ? $"var __v{values++} = " : "_ = ", start); Render.Slice(t, start, end); Render.Ins(";\n", end);
        }

        private void Markup(Mode mode)
        {
            var depth = 0;
            while (i < t.Length)
            {
                var c = t[i];
                if (mode == Mode.Line && c == '\n') { i++; return; }
                if (c == '@') { At(); continue; }
                if (c == '}' && mode == Mode.Section && depth == 0) return;
                if (c != '<' || i + 1 >= t.Length) { i++; continue; }
                if (Starts("<!--", i)) { var e = t.IndexOf("-->", i + 4, StringComparison.Ordinal); i = e < 0 ? t.Length : e + 3; continue; }
                if (t[i + 1] == '/')
                {
                    var e = t.IndexOf('>', i); i = e < 0 ? t.Length : e + 1;
                    depth = Math.Max(0, depth - 1);
                    if (mode == Mode.Element && depth == 0) return;
                    continue;
                }
                if (!IsTagStart(i)) { i++; continue; }
                if (Tag()) depth++;
                if (mode == Mode.Element && depth == 0) return;
            }
        }

        // `<Name` opens a tag only when the name ends at whitespace, `/` or `>`: `i<N;` and `a<b` do not.
        private bool IsTagStart(int p)
        {
            if (p + 1 >= t.Length || !char.IsLetter(t[p + 1])) return false;
            var q = p + 1;
            while (q < t.Length && (char.IsLetterOrDigit(t[q]) || t[q] is '.' or '-' or '_' or ':')) q++;
            return q < t.Length && (char.IsWhiteSpace(t[q]) || t[q] is '/' or '>');
        }

        /// <summary>An opening tag at i, with its attributes read; true when an end tag closes it.</summary>
        private bool Tag()
        {
            var p = i + 1;
            var nameStart = p;
            while (p < t.Length && (char.IsLetterOrDigit(t[p]) || t[p] is '.' or '-' or '_' or ':')) p++;
            var name = t[nameStart..p];
            if (component && (char.IsUpper(name[0]) || (name.Contains('.') && char.IsLetter(name[0])))) Tags.Add(new RazorTag(name, nameStart, p));
            var selfClosed = false;
            while (p < t.Length)
            {
                p = SkipWs(p);
                if (p >= t.Length) break;
                if (t[p] == '>') { p++; break; }
                if (t[p] == '/' && p + 1 < t.Length && t[p + 1] == '>') { selfClosed = true; p += 2; break; }
                var a = p;
                while (p < t.Length && !char.IsWhiteSpace(t[p]) && t[p] is not ('=' or '>') && !(t[p] == '/' && p + 1 < t.Length && t[p + 1] == '>')) p++;
                if (p == a) { p++; continue; }
                var attribute = t[a..p];
                var q = SkipWs(p);
                if (q >= t.Length || t[q] != '=') continue;
                q = SkipWs(q + 1);
                int vs, ve;
                if (q < t.Length && t[q] is '"' or '\'')
                {
                    vs = q + 1; ve = vs;
                    while (ve < t.Length && t[ve] != t[q])
                    {
                        if (t[ve] == '@' && ve + 1 < t.Length) ve = t[ve + 1] == '@' ? ve + 1 : t[ve + 1] == '(' && Match(ve + 1) is var m and >= 0 ? m : IdentStart(t[ve + 1]) ? ImplicitEnd(ve + 1) - 1 : ve;
                        ve++;
                    }
                    p = Math.Min(ve + 1, t.Length);
                }
                else
                {
                    vs = q; ve = q;
                    while (ve < t.Length && !char.IsWhiteSpace(t[ve]) && t[ve] != '>' && !(t[ve] == '/' && ve + 1 < t.Length && t[ve + 1] == '>')) ve++;
                    p = ve;
                }
                Attribute(attribute, vs, ve);
            }
            i = p;
            if (selfClosed || Void.Contains(name)) return false;
            // The text of a script or style is not markup: a `<` in it opens no tag, and only a script's `@` is read.
            if (name.Equals("script", StringComparison.OrdinalIgnoreCase) || name.Equals("style", StringComparison.OrdinalIgnoreCase))
            {
                var close = t.IndexOf("</" + name, i, StringComparison.OrdinalIgnoreCase);
                var end = close < 0 ? t.Length : close;
                while (i < end) { if (t[i] == '@' && name.Equals("script", StringComparison.OrdinalIgnoreCase)) At(); else i++; }
                var e = t.IndexOf('>', i);
                i = e < 0 ? t.Length : e + 1;
                return false;
            }
            return true;
        }

        private void Attribute(string name, int vs, int ve)
        {
            // `@onclick="Save"`, `@bind-Value="x"`, `@ref="field"`: the whole value is C#.
            if (name.StartsWith('@')) { Expression(vs < ve && t[vs] == '@' ? vs + 1 : vs, ve, attribute: true); return; }
            for (var p = vs; p < ve; p++)
            {
                if (t[p] != '@' || p + 1 >= ve) continue;
                if (t[p + 1] == '@') { p++; continue; }
                if (t[p + 1] == '(' && Match(p + 1) is var m and >= 0 && m < ve) { Expression(p + 1, m + 1, attribute: true); p = m; }
                else if (IdentStart(t[p + 1]) && (p == vs || !char.IsLetterOrDigit(t[p - 1]))) { var e = Math.Min(ImplicitEnd(p + 1), ve); Expression(p + 1, e, attribute: true); p = e - 1; }
            }
        }

        private void At()
        {
            var at = i;
            if (i + 1 >= t.Length) { i++; return; }
            var c = t[i + 1];
            if (c == '@' || c == ':') { i += 2; return; }
            if (c == '*') { var e = t.IndexOf("*@", i + 2, StringComparison.Ordinal); i = e < 0 ? t.Length : e + 2; return; }
            if (c == '(')
            {
                var m = Match(i + 1);
                if (m < 0) { Gap("an @( expression is not closed", at); i = t.Length; return; }
                Expression(i + 1, m + 1); i = m + 1; return;
            }
            if (c == '{') { i += 2; CodeBody(close: false); return; }
            if (!IdentStart(c) || (at > 0 && char.IsLetterOrDigit(t[at - 1]))) { i++; return; }
            var w = Word(i + 1);
            var after = i + 1 + w.Length;
            var next = SkipWs(after);
            if ((w is "code" or "functions") && next < t.Length && t[next] == '{')
            {
                var m = Match(next);
                if (m < 0) { Gap($"an @{w} block is not closed", at); i = t.Length; return; }
                Members.Slice(t, next + 1, m); Members.Ins("\n", m);
                i = m + 1; return;
            }
            if (w == "section" && Word(next) is { Length: > 0 } sectionName && SkipWs(next + sectionName.Length) is var brace && brace < t.Length && t[brace] == '{')
            {
                i = brace + 1; Markup(Mode.Section);
                if (i < t.Length) i++;
                return;
            }
            if (Directive.Contains(w) && LineStart(at) && !(w == "using" && next < t.Length && t[next] == '(')) { ReadDirective(w, at, after); return; }
            if (Control.Contains(w) || (w == "using" && next < t.Length && t[next] == '(')) { Statement(i + 1, w); return; }
            var end = ImplicitEnd(i + 1);
            Expression(i + 1, end);
            i = Math.Max(end, i + 1);
        }

        private bool LineStart(int at)
        {
            for (var p = at - 1; p >= 0 && t[p] != '\n'; p--) if (!char.IsWhiteSpace(t[p])) return false;
            return true;
        }

        private void ReadDirective(string w, int at, int after)
        {
            var s = after; while (s < t.Length && t[s] is ' ' or '\t') s++;
            var e = s; while (e < t.Length && t[e] is not ('\n' or '\r')) e++;
            var te = e; while (te > s && char.IsWhiteSpace(t[te - 1])) te--;
            i = e;
            if (w == "page") { D.Page = true; D.Pages.Add((s, te, at)); return; }
            if (te == s) return;
            switch (w)
            {
                case "using": Usings.Ins("using ", at); Usings.Slice(t, s, te); Usings.Ins(";\n", te); break;
                case "inject":
                    if (t.AsSpan(s, te - s).Trim().IndexOfAny(' ', '\t') < 0) { Gap("an @inject names no property", at); break; }
                    var start = Members.Length;
                    Members.Ins(cshtml ? "public " : "private ", at); Members.Slice(t, s, te); Members.Ins(" { get; set; } = default!;", te);
                    Injects.Add((start, Members.Length - start));
                    Members.Ins("\n", te);
                    break;
                case "model": D.Model = (s, te); break;
                case "inherits": D.Inherits = (s, te); break;
                case "implements": D.Implements.Add((s, te)); break;
                case "namespace": D.Namespace = t[s..te]; break;
                case "layout": D.Layout = (s, te); break;
                case "attribute": D.Attributes.Add((s, te)); break;
                case "typeparam": D.TypeParams.Add((s, te)); break;
            }
        }

        /// <summary>The start of the brace that opens the body of the statement whose keyword w ends at p, or -1.</summary>
        private int Head(ref string w, int p)
        {
            p = SkipWs(p);
            if (w == "else" && Word(p) == "if") { p = SkipWs(p + 2); w = "if"; }
            if (w is "if" or "for" or "foreach" or "while" or "switch" or "lock" or "using" or "catch" && p < t.Length && t[p] == '(')
            {
                var m = Match(p);
                if (m < 0) return -1;
                p = SkipWs(m + 1);
                if (w == "catch" && Word(p) == "when") { p = SkipWs(p + 4); if (p < t.Length && t[p] == '(') { m = Match(p); if (m < 0) return -1; p = SkipWs(m + 1); } }
            }
            return p < t.Length && t[p] == '{' ? p : -1;
        }

        /// <summary>`@if (...) { ... } else { ... }` and the other statements: their heads and code are C#, their bodies hold markup.</summary>
        private void Statement(int from, string w)
        {
            while (true)
            {
                var keyword = w;
                var brace = Head(ref w, from + keyword.Length);
                if (brace < 0) { Gap($"an @{keyword} statement has no braced body", from); i = from + keyword.Length; return; }
                Render.Slice(t, from, brace + 1);
                i = brace + 1;
                CodeBody(close: true);
                var p = SkipWs(i);
                var next = Word(p);
                if ((w is "if" or "else" && next == "else") || (w is "try" or "catch" && next is "catch" or "finally")) { Render.Ins(" ", p); w = next; from = p; continue; }
                if (w == "do" && next == "while" && SkipWs(p + 5) is var q && q < t.Length && t[q] == '(' && Match(q) is var m and >= 0)
                {
                    Render.Slice(t, p, m + 1); Render.Ins(";\n", m + 1);
                    i = m + 1;
                    if (i < t.Length && t[i] == ';') i++;
                }
                return;
            }
        }

        /// <summary>
        /// C# from i, just after an opening brace, to the brace that closes it: its text is kept, and an element or `@:` line in it is markup.
        /// shortcut: a `&lt;` after one of `{ } ; : &gt;`, or first on its line, opens markup, as Razor reads it (after `@Html.AntiForgeryToken()` a line's tag is still markup, #1236); a generic or comparison is not at a statement's start.
        /// </summary>
        private void CodeBody(bool close)
        {
            var depth = 0;
            var run = i;
            var start = Math.Max(0, i - 1);
            var previous = '{';
            void Flush(int to) { if (to > run) Render.Slice(t, run, to); }
            while (i < t.Length)
            {
                var c = t[i];
                var literal = c is '"' or '\'' or '/' ? Literal(i) : i;
                if (literal > i)
                {
                    if (c != '/') previous = 'a';
                    i = literal;
                    continue;
                }
                if (c == '{') depth++;
                else if (c == '}' && depth-- == 0)
                {
                    Flush(close ? i + 1 : i);
                    i++;
                    Render.Ins("\n", i);
                    return;
                }
                if (c == '@' && i + 1 < t.Length && t[i + 1] == ':') { Flush(i); i += 2; Markup(Mode.Line); run = i; previous = ';'; continue; }
                // `@Html.AntiForgeryToken()` in a block writes an expression: a statement of its own, which the compiler binds (#1236).
                if (c == '@' && i + 1 < t.Length && IdentStart(t[i + 1]) && !char.IsLetterOrDigit(t[i - 1])) { Flush(i); var end = ImplicitEnd(i + 1); Expression(i + 1, end); i = end; run = i; previous = ';'; continue; }
                if (c == '<' && i + 1 < t.Length && char.IsLetter(t[i + 1]) && (previous is '{' or '}' or ';' or ':' or '>' || LineStart(i)))
                {
                    Flush(i); Markup(Mode.Element); run = i; previous = '>';
                    continue;
                }
                if (!char.IsWhiteSpace(c)) previous = c;
                i++;
            }
            Flush(t.Length);
            Gap("a code block is not closed", start);
        }
    }
}
