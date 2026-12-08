using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// ASP.NET Core inbound HTTP: attribute-routed controller actions and minimal API handlers. Each endpoint, named by verb and route
/// (ANY for an action that accepts every verb), exposes its action, its handler method, or the code that maps a handler lambda.
/// Controller and action templates combine and form selectors as ASP.NET Core does, with [controller] and [action] replaced.
/// An action with no attribute route takes every conventional template (MapControllerRoute) registered by its own project or a
/// project that references it, as ASP.NET Core's application parts do: {controller}, {action}, and {area} are filled in, and a
/// template without them selects only the controller and action its defaults name. An area controller needs an {area} template.
/// Other route tokens, and routes, templates, or group prefixes that are not constants, stay unresolved.
/// A controller's View or PartialView call renders the .cshtml view its name finds in the project's Views/&lt;Controller&gt;/ then Views/Shared/
/// folders (an area's own folders first), or the action's name when none is given, or the ~/ path it names (#1229). The link rests on that
/// convention, so it is inferred; a name that finds no view, or is not a constant, stays unresolved.
/// </summary>
public sealed class AspNetCore : IExtractor
{
    public string Id => "aspnet_core";

    private const string Mvc = "Microsoft.AspNetCore.Mvc";

    private static readonly Dictionary<string, string> Verbs = new()
    {
        ["HttpGetAttribute"] = "GET", ["HttpPostAttribute"] = "POST", ["HttpPutAttribute"] = "PUT", ["HttpDeleteAttribute"] = "DELETE",
        ["HttpPatchAttribute"] = "PATCH", ["HttpHeadAttribute"] = "HEAD", ["HttpOptionsAttribute"] = "OPTIONS",
    };

    private static readonly Dictionary<string, string> MapVerbs = new() { ["MapGet"] = "GET", ["MapPost"] = "POST", ["MapPut"] = "PUT", ["MapDelete"] = "DELETE", ["MapPatch"] = "PATCH" };

    private static readonly Regex Token = new(@"\[(controller|action)\]", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    /// <summary>A [Route] (no verb) or [HttpX] attribute.</summary>
    private sealed record RouteAttribute(string? Verb, string? Template, SyntaxNode Site);

    private sealed record Selector(IReadOnlyList<string> Verbs, string? Template, SyntaxNode Site);

    /// <summary>A conventional template (null when not a constant), its constant defaults, and the projects whose controllers it reaches.</summary>
    private sealed record Conventional(ExtractionContext Context, string Name, string? Template, IReadOnlyDictionary<string, string> Defaults, IReadOnlySet<string> Parts, SyntaxNode Site);

    /// <summary>An action with no attribute route, waiting for the conventional templates of every project.</summary>
    private sealed record Unrouted(ExtractionContext Context, string Assembly, string Controller, string Action, string? Area, IReadOnlyList<string> Verbs, SyntaxNode Site, string ActionId);

    private static readonly Regex Parameter = new(@"\{\**(?<name>[^}:=?]+)[^}]*\}", RegexOptions.CultureInvariant);

    private readonly List<Conventional> conventional = [];
    private readonly List<Unrouted> unrouted = [];

    public void Extract(ExtractionContext context)
    {
        ViewSearch? views = null;
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                switch (node)
                {
                    case TypeDeclarationSyntax declaration when model.GetDeclaredSymbol(declaration) is INamedTypeSymbol controller && IsController(controller):
                        foreach (var method in declaration.Members.OfType<MethodDeclarationSyntax>())
                            if (model.GetDeclaredSymbol(method) is IMethodSymbol action && IsAction(action) && context.LocalIdOf(action) is { } actionId)
                                Action(context, controller, action, method, actionId);
                        break;
                    // A call that edits a view location list is read by every View call of the project, in any file (#1242); it reads none (#1252).
                    case InvocationExpressionSyntax invocation when LocationEdit(invocation) is not null:
                        context.Trace?.Touch("fw+", LocationsKey);
                        break;
                    case InvocationExpressionSyntax invocation when InvocationName(invocation) == "MapControllerRoute":
                        Register(context, model, invocation);
                        break;
                    case InvocationExpressionSyntax invocation when MapVerbs.TryGetValue(InvocationName(invocation), out var verb):
                        Minimal(context, model, invocation, verb);
                        break;
                    // A call named View, or any call in a class with a base type, which may reach a base controller's View overload (#1245).
                    case InvocationExpressionSyntax invocation when InvocationName(invocation) is "View" or "PartialView" or "ViewComponent" || invocation.Ancestors().OfType<TypeDeclarationSyntax>().FirstOrDefault()?.BaseList is not null:
                        View(context, model, invocation, ref views);
                        break;
                }
            }
        }
    }

    private static bool IsController(INamedTypeSymbol type) =>
        type is { TypeKind: TypeKind.Class, IsAbstract: false, IsGenericType: false, DeclaredAccessibility: Accessibility.Public }
        && BaseTypes(type).Any(t => IsType(t, Mvc, "ControllerBase") || t.GetAttributes().Any(a => BaseTypes(a.AttributeClass).Any(c => IsType(c, Mvc, "ControllerAttribute"))));

    private static bool IsAction(IMethodSymbol method) =>
        method is { MethodKind: MethodKind.Ordinary, DeclaredAccessibility: Accessibility.Public, IsStatic: false, IsAbstract: false, IsGenericMethod: false }
        && !method.GetAttributes().Any(a => IsType(a.AttributeClass, Mvc, "NonActionAttribute"));

    private void Action(ExtractionContext context, INamedTypeSymbol controller, IMethodSymbol action, MethodDeclarationSyntax declaration, string actionId)
    {
        // ASP.NET Core takes controller routes from the nearest class that declares any, so a derived [Route] replaces the base one.
        var controllerTemplates = BaseTypes(controller).Select(t => Routes(t).Where(r => r is { Verb: null, Template: not null }).Select(r => r.Template).ToList()).FirstOrDefault(l => l.Count > 0) ?? [null];
        var controllerName = controller.Name.Length > "Controller".Length && controller.Name.EndsWith("Controller", StringComparison.Ordinal) ? controller.Name[..^"Controller".Length] : controller.Name;
        var actionName = action.Name.Length > "Async".Length && action.Name.EndsWith("Async", StringComparison.Ordinal) ? action.Name[..^"Async".Length] : action.Name;
        foreach (var selector in Selectors(action, declaration))
            foreach (var controllerTemplate in controllerTemplates)
            {
                if (Combine(controllerTemplate, selector.Template) is not { } template)
                {
                    var area = BaseTypes(controller).SelectMany(t => t.GetAttributes()).FirstOrDefault(a => IsType(a.AttributeClass, Mvc, "AreaAttribute"))?.ConstructorArguments.FirstOrDefault().Value as string;
                    unrouted.Add(new Unrouted(context, context.Compilation.AssemblyName!, controllerName, actionName, area, selector.Verbs, selector.Site, actionId));
                    // A warm process reads an action with every conventional route that reaches its project, and relates its routes to the action's file (#1196).
                    context.Trace?.Touch("gather?", $"route#{context.Compilation.AssemblyName}");
                    context.Trace?.Entry(("route", unrouted.Count - 1));
                    continue;
                }
                var route = Token.Replace(template, m => m.Groups[1].Value.Equals("controller", StringComparison.OrdinalIgnoreCase) ? controllerName : actionName);
                if (route.Contains('['))
                {
                    context.Unresolved("exposes", actionId, selector.Site, "outside_capability", Rule("attribute_route", "the route uses a token the rules do not model"));
                    continue;
                }
                foreach (var verb in selector.Verbs) Expose(context, verb, route, selector.Site, actionId, "attribute_route");
            }
    }

    private const string ViewConvention = "a view is found by its name in the MVC view folders, a convention";
    private const string LocationsKey = "fw#mvc_view_locations";
    private static readonly string[] ViewKinds = ["View", "PartialView", "ViewComponent"];

    /// <summary>The views of a project by path, and the view location formats of its Razor options, in the order the framework searches them.</summary>
    private sealed record ViewSearch(Dictionary<string, (string Id, string Path)> Views, List<string> Formats, List<string> AreaFormats, bool Dynamic);

    /// <summary>A View, PartialView or ViewComponent a call reaches, with its constant name (null when it has none, and why), and whether the name is a parameter of the enclosing method.</summary>
    private sealed record ViewCall(string Kind, string? Name, string? Why, bool Parameter);

    private static string Forwarder(IMethodSymbol method) => $"fw#mvc_forwarder#{method.OriginalDefinition.ToDisplayString()}";

    /// <summary>The ViewLocationFormats or AreaViewLocationFormats member a call adds to, inserts into or clears, else null.</summary>
    private static MemberAccessExpressionSyntax? LocationEdit(InvocationExpressionSyntax invocation) =>
        invocation.Expression is MemberAccessExpressionSyntax { Name.Identifier.Text: "Add" or "Insert" or "Clear", Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "ViewLocationFormats" or "AreaViewLocationFormats" } list } ? list : null;

    private static (string? Text, bool Parameter) Value(IOperation value, Func<IParameterSymbol, (string?, bool)> bind)
    {
        while (value is IConversionOperation c) value = c.Operand;
        return value is IParameterReferenceOperation p ? bind(p.Parameter) : (value.ConstantValue.Value as string, false);
    }

    /// <summary>
    /// The views a call renders: the call itself when it is a Controller.View, PartialView or ViewComponent, else the ones the body of a repository
    /// method on a controller type passes its arguments to, up to two methods deep, a parameter standing for the argument of the call (#1245).
    /// Null when the call is none of these.
    /// </summary>
    private static List<ViewCall>? ViewCalls(ExtractionContext context, IInvocationOperation operation, Func<IParameterSymbol, (string?, bool)> bind, string action, int depth, List<IMethodSymbol> chain)
    {
        var target = operation.TargetMethod;
        if (IsType(target.ContainingType, Mvc, "Controller"))
        {
            if (!ViewKinds.Contains(target.Name)) return null;
            var named = operation.Arguments.FirstOrDefault(a => a is { Parameter.Name: "viewName" or "componentName", ArgumentKind: ArgumentKind.Explicit });
            var (name, parameter) = named is not null ? Value(named.Value, bind) : (target.Name == "ViewComponent" ? null : action, false);
            return [new(target.Name, name, name is null ? "the view name is not a compile-time constant" : null, parameter)];
        }
        if (target.DeclaringSyntaxReferences.Length == 0 || !BaseTypes(target.ContainingType).Any(t => IsType(t, Mvc, "Controller"))) return null;
        // A call site reads its forwarder's body, so a warm process reads the call again when the body changes, and only then (#1252).
        context.Trace?.Touch("fw?", Forwarder(target));
        var definition = target.OriginalDefinition;
        var found = new List<ViewCall>();
        if (depth > 0 && !chain.Contains(definition, SymbolEqualityComparer.Default))
        {
            chain.Add(definition);
            (string?, bool) Bind(IParameterSymbol p) => operation.Arguments.FirstOrDefault(a => SymbolEqualityComparer.Default.Equals(a.Parameter?.OriginalDefinition, p.OriginalDefinition)) is { } a ? Value(a.Value, bind) : (null, false);
            foreach (var reference in definition.DeclaringSyntaxReferences)
            {
                var body = reference.GetSyntax();
                if (DependencyInjection.Compilation(context, body.SyntaxTree) is not { } compilation) continue;
                var model = compilation == context.Compilation ? context.Model(body.SyntaxTree) : compilation.GetSemanticModel(body.SyntaxTree, ignoreAccessibility: true);
                foreach (var invocation in body.DescendantNodes().OfType<InvocationExpressionSyntax>())
                    if (model.GetOperation(invocation) is IInvocationOperation inner && ViewCalls(context, inner, Bind, action, depth - 1, chain) is { } calls) found.AddRange(calls);
            }
        }
        // A method named like the framework's that forwards nowhere is a view the rules cannot see; any other helper is not a view call.
        return found.Count > 0 ? found : ViewKinds.Contains(target.Name) ? [new(target.Name, null, $"{target.Name} of the repository's controller reaches no Controller.{target.Name} call the forwarder walk follows: the view name passes through a field or object, or past two methods, which it does not follow", false)] : null;
    }

    // shortcut: [ActionName] and IViewLocationExpander are not modelled, and a format added with a non-constant string only notes it in the reason; add them when a repository relies on them.
    private static void View(ExtractionContext context, SemanticModel model, InvocationExpressionSyntax invocation, ref ViewSearch? views)
    {
        if (model.GetOperation(invocation) is not IInvocationOperation operation
            || invocation.FirstAncestorOrSelf<MethodDeclarationSyntax>() is not { } declaration || model.GetDeclaredSymbol(declaration) is not IMethodSymbol { ContainingType: { } controller } action
            || context.OwnerOf(invocation) is not { } caller) return;
        // The method's own body is a forwarder's, which its callers read again when it changes.
        context.Trace?.Touch("fw+", Forwarder(action));
        if (ViewCalls(context, operation, _ => (null, true), Trim(action.Name, "Async"), 2, []) is not { } calls) return;
        context.Trace?.Touch("fw?", LocationsKey);
        foreach (var call in calls)
        {
            // A forwarder on a base controller is followed from its callers: its own folder is no controller's.
            if (!IsAction(action) && (call.Name is null && call.Parameter || controller.IsAbstract)) continue;
            Render(context, invocation, caller, controller, call, ref views);
        }
    }

    private static void Render(ExtractionContext context, InvocationExpressionSyntax invocation, string caller, INamedTypeSymbol controller, ViewCall call, ref ViewSearch? views)
    {
        if (call.Name is not { } name)
        {
            context.Unresolved("renders", caller, invocation, "outside_capability", Rule("mvc_view", call.Why));
            return;
        }
        var detail = Rule("mvc_view");
        var search = views ??= Search(context);
        var area = BaseTypes(controller).SelectMany(t => t.GetAttributes()).FirstOrDefault(a => IsType(a.AttributeClass, Mvc, "AreaAttribute"))?.ConstructorArguments.FirstOrDefault().Value as string;
        var folder = Trim(controller.Name, "Controller");
        string Fill(string format) => format.Replace("{0}", name).Replace("{1}", folder).Replace("{2}", area).TrimStart('~', '/');
        List<string> candidates = name.StartsWith("~/", StringComparison.Ordinal) || name.StartsWith('/') ? [name.TrimStart('~', '/')]
            : call.Kind == "ViewComponent" ? (area is null ? [] : new List<string> { $"Areas/{area}/Views/{folder}/Components/{name}/Default.cshtml", $"Areas/{area}/Views/Shared/Components/{name}/Default.cshtml" })
                .Concat([$"Views/{folder}/Components/{name}/Default.cshtml", $"Views/Shared/Components/{name}/Default.cshtml"]).ToList()
            : (area is null ? search.Formats : search.AreaFormats).Select(Fill).ToList();
        var root = context.Project.Directory.Length > 0 ? context.Project.Directory + "/" : "";
        if (candidates.FirstOrDefault(c => search.Views.ContainsKey(root + c)) is { } found)
        {
            var (view, file) = search.Views[root + found];
            detail["inferred"] = ViewConvention;
            context.Relate("renders", caller, invocation, view, detail);
            // The controller's file uses the view's, so a change to the view reaches it through imports, as a file subject is followed.
            var path = context.PathOf(invocation.SyntaxTree)!;
            context.AddRelationship(new FactRelationship("imports", "framework_adapter", FactRef.OfFile(path), new FactSite(path, context.RangeOf(invocation)), "resolved", FactRef.OfFile(file), Detail: detail));
        }
        else
        {
            detail["name"] = name;
            detail["why"] = $"no view is found at {string.Join(", ", candidates)}" + (search.Dynamic ? "; a view location format that is not a constant is also configured" : "");
            context.Unresolved("renders", caller, invocation, "unknown_name", detail);
        }
    }

    /// <summary>
    /// The generated class of each .cshtml file, by its path, and the constant formats the project adds to the view engine's location lists, in
    /// order, a Clear dropping the defaults and what came before: from every tree of the compilation, since a warm process reads only some.
    /// </summary>
    private static ViewSearch Search(ExtractionContext context)
    {
        var views = new Dictionary<string, (string Id, string Path)>(StringComparer.OrdinalIgnoreCase);
        List<string> formats = ["/Views/{1}/{0}.cshtml", "/Views/Shared/{0}.cshtml"], areas = ["/Areas/{2}/Views/{1}/{0}.cshtml", "/Areas/{2}/Views/Shared/{0}.cshtml", "/Views/Shared/{0}.cshtml"];
        var dynamic = false;
        foreach (var tree in context.Compilation.SyntaxTrees)
        {
            if (context.PathOf(tree) is { } path && path.EndsWith(".cshtml", StringComparison.OrdinalIgnoreCase))
            {
                if (tree.GetRoot().DescendantNodes().OfType<ClassDeclarationSyntax>().FirstOrDefault() is { } declaration
                    && context.Model(tree).GetDeclaredSymbol(declaration) is { } symbol && context.LocalIdOf(symbol) is { } id) views.TryAdd(path, (id, path));
                continue;
            }
            if (!tree.GetText().ToString().Contains("ViewLocationFormats", StringComparison.Ordinal)) continue;
            var model = context.Model(tree);
            foreach (var call in tree.GetRoot().DescendantNodes().OfType<InvocationExpressionSyntax>())
            {
                if (LocationEdit(call) is not { } member) continue;
                if (model.GetSymbolInfo(member).Symbol is IPropertySymbol property && !IsType(property.ContainingType, "Microsoft.AspNetCore.Mvc.Razor", "RazorViewEngineOptions")) continue;
                var list = member.Name.Identifier.Text == "AreaViewLocationFormats" ? areas : formats;
                var arguments = call.ArgumentList.Arguments;
                var text = Text(model, arguments.LastOrDefault()?.Expression);
                switch (InvocationName(call))
                {
                    case "Clear": list.Clear(); break;
                    case "Add" when arguments.Count == 1: if (text is null) dynamic = true; else list.Add(text); break;
                    case "Insert" when arguments.Count == 2 && model.GetConstantValue(arguments[0].Expression).Value is int index:
                        if (text is null) dynamic = true; else list.Insert(Math.Clamp(index, 0, list.Count), text);
                        break;
                    default: dynamic = true; break;
                }
            }
        }
        return new(views, formats, areas, dynamic);
    }

    private static string Trim(string name, string suffix) => name.Length > suffix.Length && name.EndsWith(suffix, StringComparison.Ordinal) ? name[..^suffix.Length] : name;

    // shortcut: MapDefaultControllerRoute, MapAreaControllerRoute, and [ActionName] are not modelled; add them when a repository relies on them.
    private void Register(ExtractionContext context, SemanticModel model, InvocationExpressionSyntax invocation)
    {
        ArgumentSyntax? Argument(string name)
        {
            if (model.GetOperation(invocation) is IInvocationOperation { TargetMethod: var method } operation)
                return InNamespace(method, "Microsoft.AspNetCore") ? operation.Arguments.FirstOrDefault(a => a.Parameter?.Name == name)?.Syntax as ArgumentSyntax : null;
            // Microsoft.AspNetCore did not resolve (no build evaluation, so no implicit usings): read the arguments by name, else by position.
            // shortcut: this reads any call named MapControllerRoute whose receiver type is unresolved; narrow it if another API shares the name.
            var args = invocation.ArgumentList.Arguments;
            return args.FirstOrDefault(a => a.NameColon?.Name.Identifier.Text == name) ?? (Array.IndexOf(["name", "pattern", "defaults"], name) is var i and >= 0 && i < args.Count && args[i].NameColon is null ? args[i] : null);
        }
        if (model.GetOperation(invocation) is IInvocationOperation { TargetMethod: var target } && !InNamespace(target, "Microsoft.AspNetCore")) return;
        var defaults = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (Argument("defaults")?.Expression is AnonymousObjectCreationExpressionSyntax anonymous)
            foreach (var member in anonymous.Initializers)
                if (member.NameEquals?.Name.Identifier.Text is { } key && Text(model, member.Expression) is { } value) defaults[key] = value;
        var parts = context.Compilation.References.OfType<CompilationReference>().Select(r => r.Compilation.AssemblyName!).Append(context.Compilation.AssemblyName!).ToHashSet(StringComparer.Ordinal);
        var name = Argument("name") is { } n ? Text(model, n.Expression) ?? "" : "";
        var template = Argument("pattern") is { } p ? Text(model, p.Expression) : null;
        conventional.Add(new Conventional(context, name, template, defaults, parts, invocation));
        // What the route gives the actions of each project it reaches, so a warm process reads them again when it changes (#1196); and
        // that a route exists, which an action no route reaches reads.
        var gives = $"{name}\u0001{template ?? "\u0002"}\u0001{string.Join(",", defaults.OrderBy(d => d.Key, StringComparer.OrdinalIgnoreCase).Select(d => $"{d.Key}={d.Value}"))}";
        foreach (var part in parts) context.Trace?.Touch("gather+", $"route#{part}\0{gives}");
        context.Trace?.Touch("gather+", "route\0");
    }

    public void Finish()
    {
        for (var i = 0; i < unrouted.Count; i++)
        {
            var a = unrouted[i];
            a.Context.Trace?.Enter(("route", i));
            var reach = conventional.Where(t => t.Parts.Contains(a.Assembly)).ToList();
            if (reach.Count == 0) a.Context.Trace?.Touch("gather?", "route");
            var routed = false;
            foreach (var t in reach)
            {
                if (t.Template is null || Route(t.Template, t.Defaults, a) is not { } route) continue;
                routed = true;
                foreach (var verb in a.Verbs)
                    a.Context.Relate("exposes", t.Context.Declare("endpoint", Endpoint(verb, route), t.Site), a.Site, a.ActionId, new Dictionary<string, string> { ["rule"] = "conventional_route", ["route"] = t.Name });
            }
            if (reach.FirstOrDefault(t => t.Template is null) is { } computed)
                a.Context.Unresolved("exposes", a.ActionId, a.Site, "outside_capability", new Dictionary<string, string> { ["rule"] = "conventional_route", ["route"] = computed.Name, ["why"] = "the route template is not a compile-time constant" });
            else if (!routed)
                a.Context.Unresolved("exposes", a.ActionId, a.Site, "outside_capability", conventional.Count == 0
                    ? Rule("attribute_route", "the action is conventionally routed")
                    : Rule("conventional_route", "no registered conventional route reaches the action"));
        }
    }

    /// <summary>
    /// The route a conventional template gives an action, or null when it cannot select it: controller, action, and area each come
    /// from a template parameter or must equal the template's default; an action outside any area needs a template with neither.
    /// </summary>
    private static string? Route(string template, IReadOnlyDictionary<string, string> defaults, Unrouted a)
    {
        var parameters = Parameter.Matches(template).Select(m => m.Groups["name"].Value).ToHashSet(StringComparer.OrdinalIgnoreCase);
        bool Selects(string key, string? value) => value is null
            ? !parameters.Contains(key) && !defaults.ContainsKey(key)
            : parameters.Contains(key) || (defaults.TryGetValue(key, out var d) && d.Equals(value, StringComparison.OrdinalIgnoreCase));
        if (!Selects("controller", a.Controller) || !Selects("action", a.Action) || !Selects("area", a.Area)) return null;
        return Parameter.Replace(template, m => m.Groups["name"].Value.ToLowerInvariant() switch
        {
            "controller" => a.Controller,
            "action" => a.Action,
            "area" => a.Area!,
            _ => m.Value,
        });
    }

    private static List<RouteAttribute> Routes(ISymbol symbol)
    {
        var routes = new List<RouteAttribute>();
        foreach (var attribute in symbol.GetAttributes())
        {
            if (attribute is not { AttributeClass: { } type, ApplicationSyntaxReference: { } reference } || Namespace(type) != Mvc) continue;
            var verb = Verbs.GetValueOrDefault(type.Name);
            if (verb is null && type.Name != "RouteAttribute") continue;
            routes.Add(new RouteAttribute(verb, attribute.ConstructorArguments is [{ Value: string template }, ..] ? template : null, reference.GetSyntax()));
        }
        return routes;
    }

    /// <summary>
    /// ASP.NET Core's selectors: one per attribute that carries a template. Verb attributes without a template constrain a [Route]'s verbs,
    /// and beside templated verb attributes they form a selector of their own on the controller's route.
    /// </summary>
    private static List<Selector> Selectors(IMethodSymbol action, MethodDeclarationSyntax declaration)
    {
        var routes = Routes(action);
        var silent = routes.Where(r => r is { Template: null, Verb: not null }).ToList();
        List<string> silentVerbs = silent.Count > 0 ? silent.Select(r => r.Verb!).Distinct().ToList() : ["ANY"];
        var defining = routes.Where(r => r.Template is not null).ToList();
        var selectors = defining.Select(r => new Selector(r.Verb is { } verb ? [verb] : silentVerbs, r.Template, r.Site)).ToList();
        if (defining.Count == 0 || (silent.Count > 0 && defining.All(r => r.Verb is not null)))
            selectors.Add(new Selector(silentVerbs, null, silent.FirstOrDefault()?.Site ?? declaration));
        return selectors;
    }

    /// <summary>An action template starting with / or ~/ replaces the controller's; otherwise the two join. Null when neither exists.</summary>
    private static string? Combine(string? controller, string? action) =>
        action is not null && (action.StartsWith('/') || action.StartsWith("~/", StringComparison.Ordinal)) ? action
        : controller is null ? action
        : action is null ? controller
        : $"{controller.TrimEnd('/')}/{action}";

    private static void Minimal(ExtractionContext context, SemanticModel model, InvocationExpressionSyntax invocation, string verb)
    {
        ArgumentSyntax pattern;
        ArgumentSyntax? handler;
        var missing = model.GetOperation(invocation) is not IInvocationOperation;
        if (missing)
        {
            // Microsoft.AspNetCore did not resolve (no build evaluation, so no restore): read the call by its name and arguments.
            // shortcut: any receiver is taken as the application or a MapGroup chain; a group passed in as a parameter loses its prefix.
            var args = invocation.ArgumentList.Arguments;
            if (args.Count < 2) return;
            (pattern, handler) = (args[0], args[1]);
        }
        else
        {
            if (model.GetOperation(invocation) is not IInvocationOperation { TargetMethod: var method } operation || !InNamespace(method, "Microsoft.AspNetCore")) return;
            if (operation.Arguments.FirstOrDefault(a => a.Parameter?.Name == "pattern") is not { Parameter.Ordinal: var ordinal, Syntax: ArgumentSyntax found }) return;
            pattern = found;
            handler = operation.Arguments.FirstOrDefault(a => a.Parameter?.Ordinal == ordinal + 1)?.Syntax as ArgumentSyntax;
        }
        var named = handler is null ? null : model.GetSymbolInfo(handler.Expression).Symbol as IMethodSymbol ?? model.GetMemberGroup(handler.Expression).OfType<IMethodSymbol>().FirstOrDefault();
        var target = named is { MethodKind: MethodKind.Ordinary } && context.LocalIdOf(named) is { } handlerId ? handlerId : context.OwnerOf(invocation);
        if (target is null) return;
        var builder = (invocation.Expression as MemberAccessExpressionSyntax)?.Expression;
        var prefix = missing ? UntypedPrefix(model, builder) : Prefix(model, builder);
        if (prefix is null || Text(model, pattern.Expression) is not { } path)
        {
            context.Unresolved("exposes", target, invocation, "outside_capability", Rule("minimal_api", "the route is not a compile-time constant"));
            return;
        }
        Expose(context, verb, $"{prefix}/{path.TrimStart('/')}", invocation, target, "minimal_api", ApiVersions(model, builder));
    }

    /// <summary>The API versions a route group chain declares with HasApiVersion or MapToApiVersion (<c>(1, 0)</c> or <c>(1.0)</c> read as 1.0), sorted and joined by a comma; null when it declares none.</summary>
    private static string? ApiVersions(SemanticModel model, ExpressionSyntax? receiver)
    {
        var versions = new SortedSet<string>(StringComparer.Ordinal);
        for (receiver = receiver is null ? null : Origin(model, receiver); receiver is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax access } call; receiver = Origin(model, access.Expression))
        {
            if (InvocationName(call) is not ("HasApiVersion" or "MapToApiVersion")) continue;
            var args = call.ArgumentList.Arguments.Select(a => a.Expression is ObjectCreationExpressionSyntax { ArgumentList: { } inner } ? inner.Arguments.Select(i => i.Expression).ToList() : [a.Expression]).FirstOrDefault() ?? [];
            var numbers = args.Select(a => model.GetConstantValue(a).Value).ToList();
            if (numbers.Count == 0 || numbers.Any(n => n is null)) continue;
            versions.Add(numbers.Count > 1 && numbers.All(n => n is int) ? string.Join('.', numbers) : numbers[0] is string text ? text : Convert.ToDecimal(numbers[0], System.Globalization.CultureInfo.InvariantCulture).ToString("0.0", System.Globalization.CultureInfo.InvariantCulture));
        }
        return versions.Count == 0 ? null : string.Join(',', versions);
    }

    /// <summary>The path of a MapGroup chain read by name, for a builder whose type did not resolve; empty when the chain holds no MapGroup.</summary>
    private static string? UntypedPrefix(SemanticModel model, ExpressionSyntax? receiver)
    {
        if (receiver is null) return null;
        receiver = Origin(model, receiver);
        while (receiver is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax access } call)
        {
            if (InvocationName(call) == "MapGroup")
                return UntypedPrefix(model, access.Expression) is { } outer && Text(model, call.ArgumentList.Arguments.FirstOrDefault()?.Expression) is { } prefix ? $"{outer.TrimEnd('/')}/{prefix.Trim('/')}" : null;
            receiver = access.Expression;
        }
        return "";
    }

    /// <summary>
    /// The path a route builder adds: empty for the application, the MapGroup prefixes for a group, null when a prefix is unknown.
    /// A builder typed as IEndpointRouteBuilder is taken as the application.
    /// </summary>
    private static string? Prefix(SemanticModel model, ExpressionSyntax? receiver)
    {
        if (receiver is null) return null;
        receiver = Origin(model, receiver);
        if (!IsType(model.GetTypeInfo(receiver).Type, "Microsoft.AspNetCore.Routing", "RouteGroupBuilder")) return "";
        return receiver is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax access } group && InvocationName(group) == "MapGroup"
            && Prefix(model, access.Expression) is { } outer && Text(model, group.ArgumentList.Arguments.FirstOrDefault()?.Expression) is { } prefix
            ? $"{outer.TrimEnd('/')}/{prefix.Trim('/')}"
            : null;
    }

    private static void Expose(ExtractionContext context, string verb, string route, SyntaxNode site, string target, string rule, string? versions = null)
    {
        var name = Endpoint(verb, route);
        // The first route of a path keeps its name; the same verb and path under other API versions is another endpoint, named with its versions.
        if (versions is not null && !context.Registry.EndpointVersions.TryAdd(name, versions) && context.Registry.EndpointVersions[name] != versions) name = $"{name} (v{versions})";
        var endpoint = context.Declare("endpoint", name, site);
        context.Relate("exposes", endpoint, site, target, Rule(rule));
    }
}
