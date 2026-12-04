using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// In-house HTTP and messaging wrappers a repository declares in <c>.proofmesh/clients.yaml</c>. A call to a declared method is an HTTP
/// call (a service, an endpoint) or a publish to or consume of a channel, and makes the facts the built-in rules make: calls_service,
/// dispatches_to an endpoint, publishes, consumes. Each fact's rule is <c>declared:&lt;name&gt;</c>. A declared value that is not a constant
/// stays unresolved on the caller; nothing is guessed. Data, not code: the file names methods, and this rule matches them.
/// </summary>
public sealed class DeclaredClients(JsonNode config) : IExtractor
{
    public string Id => "declared_clients";

    private sealed record Value(string? Const, JsonNode? Arg, int? TypeArgument, int? ArgumentType, bool Config, bool UnknownPrefix, JsonObject? Via, Regex? Capture);
    private sealed record Declared(string Name, string Kind, string? Type, string? Method, Value? Service, Value? Path, Value? Verb, Value? Channel, string? Transport);

    private readonly List<Declared> rules = (config.AsArray()).OfType<JsonObject>().Select(r => new Declared(
        r["name"]!.GetValue<string>(), r["kind"]!.GetValue<string>(), r["match"]!["type"]?.GetValue<string>(), r["match"]!["method"]?.GetValue<string>(),
        ReadValue(r["service"]), ReadValue(r["path"]), ReadValue(r["verb"]), ReadValue(r["channel"]), r["transport"]?.GetValue<string>())).ToList();

    private static Value? ReadValue(JsonNode? node) => node switch
    {
        JsonObject o => new Value(o["const"]?.GetValue<string>(), o["arg"], o["type_argument"]?.GetValue<int>(), o["argument_type"]?.GetValue<int>(), o["config"]?.GetValue<bool>() ?? false,
            o["unknown_prefix"]?.GetValue<bool>() ?? false, o["via"] as JsonObject, o["capture"] is { } c ? new Regex(c.GetValue<string>(), RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1)) : null),
        null => null,
        _ => new Value(node.GetValue<string>(), null, null, null, false, false, null, null),
    };

    /// <summary>Whether a declared rule already claims calls to this method, so no other rule may read the call site again.</summary>
    internal bool Covers(IMethodSymbol method) => rules.Any(r => (r.Method is null || r.Method == method.Name) && (r.Type is null || Supertypes(method.ContainingType).Any(t => Conventions.Matches(t, r.Type))));

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var invocation in tree.GetRoot().DescendantNodes().OfType<InvocationExpressionSyntax>())
            {
                var name = InvocationName(invocation);
                var candidates = rules.Where(r => r.Method is null || r.Method == name).ToList();
                if (candidates.Count == 0 || model.GetOperation(invocation) is not IInvocationOperation call || context.OwnerOf(invocation) is not { } caller) continue;
                foreach (var rule in candidates.Where(r => (r.Method is null || r.Method == call.TargetMethod.Name) && (r.Type is null || Supertypes(call.TargetMethod.ContainingType).Any(t => Conventions.Matches(t, r.Type)))))
                    Apply(context, rule, call, invocation, caller);
            }
        }
    }

    private void Apply(ExtractionContext context, Declared rule, IInvocationOperation call, InvocationExpressionSyntax site, string caller)
    {
        var id = $"declared:{rule.Name}";
        if (rule.Kind == "http")
        {
            if (rule.Service is { } service)
            {
                var (name, why) = Resolve(context, call, service);
                if (name is not null) context.Relate("calls_service", caller, site, context.Declare("service", name, site), Rule(id));
                else context.Unresolved("calls_service", caller, site, "outside_capability", Rule(id, $"the service is not known: {why}"));
            }
            if (rule.Path is { } path)
            {
                var (route, why) = Resolve(context, call, path, template: true);
                var (verb, verbWhy) = rule.Verb is { } v ? Resolve(context, call, v) : ("ANY", null);
                if (route is not null && verb is not null)
                {
                    var clean = Regex.Replace(route, @"^[A-Za-z][A-Za-z0-9+.-]*://[^/]*", "").Split('?', '#')[0];
                    context.Relate("dispatches_to", caller, site, context.Declare("endpoint", Endpoint(verb.ToUpperInvariant(), clean), site), new Dictionary<string, string> { ["direction"] = "outbound", ["rule"] = id });
                }
                else context.Unresolved("dispatches_to", caller, site, "outside_capability", Rule(id, route is null ? $"the path is not known: {why}" : $"the verb is not known: {verbWhy}"));
            }
        }
        else if (rule.Channel is { } channel)
        {
            var relationship = rule.Kind == "publish" ? "publishes" : "consumes";
            var (name, why) = Resolve(context, call, channel);
            if (name is not null)
            {
                var full = rule.Transport is null ? name : $"{rule.Transport}:{name}";
                context.Relate(relationship, caller, site, context.Declare("channel", full, site, name), Rule(id));
            }
            else context.Unresolved(relationship, caller, site, "outside_capability", Rule(id, $"the channel is not known: {why}"));
        }
    }

    /// <summary>A declared value for one call: its text, or why it is not known. A template makes each non-constant part of a path a <c>{param}</c> segment.</summary>
    private static (string? Text, string? Why) Resolve(ExtractionContext context, IInvocationOperation call, Value value, bool template = false)
    {
        string? text;
        if (value.Const is not null) text = value.Const;
        else if (value.Arg is { } a)
        {
            var argument = call.Arguments.FirstOrDefault(x => a is JsonValue j && j.TryGetValue<int>(out var i) ? x.Parameter?.Ordinal == i : x.Parameter?.Name == a.GetValue<string>());
            if (argument is null) return (null, $"argument {a} is not passed");
            var operation = Unwrap(argument.Value);
            if (value.Config) text = operation.Syntax is ExpressionSyntax expression ? Configuration.Read(context.Model(expression.SyntaxTree), expression)?.Path : null;
            else if (operation.ConstantValue is { HasValue: true, Value: string constant }) text = constant;
            else text = value.UnknownPrefix ? After(operation) : template ? Template(operation) : null;
            if (text is null) return (null, value.Config ? "it does not read a constant configuration key" : "it is not a compile-time constant");
        }
        else
        {
            var index = (value.TypeArgument ?? value.ArgumentType)!.Value;
            var type = value.TypeArgument is not null ? call.TargetMethod.TypeArguments.ElementAtOrDefault(index) : Unwrap(call.Arguments.FirstOrDefault(x => x.Parameter?.Ordinal == index)?.Value)?.Type;
            (text, var why) = FromType(context, type, value);
            if (text is null) return (null, why);
        }
        if (value.Capture is { } capture)
        {
            var match = capture.Match(text);
            text = match.Success ? (match.Groups.Count > 1 ? match.Groups[1].Value : match.Value) : "";
            if (text.Length == 0) return (null, "it does not match the capture pattern");
        }
        return (text, null);
    }

    private static IOperation Unwrap(IOperation? operation)
    {
        while (operation is IConversionOperation conversion) operation = conversion.Operand;
        return operation!;
    }

    /// <summary>The constant text after the last non-constant part of an interpolated string or concatenation; what comes before it is an environment prefix.</summary>
    private static string? After(IOperation operation)
    {
        var parts = Parts(operation).ToList();
        var text = string.Concat(parts.Skip(parts.FindLastIndex(p => p is null) + 1)).TrimStart('.', '-', '_', ':', '/');
        return text.Length > 0 ? text : null;
    }

    /// <summary>A path built from constant text and holes, each hole a <c>{param}</c>, so a literal segment must still match literally; null when nothing is literal.</summary>
    private static string? Template(IOperation operation)
    {
        var parts = Parts(operation).ToList();
        return parts.Any(p => p is { Length: > 0 }) ? string.Concat(parts.Select(p => p ?? "{param}")) : null;
    }

    private static IEnumerable<string?> Parts(IOperation operation)
    {
        if (operation.ConstantValue is { HasValue: true, Value: string constant }) { yield return constant; yield break; }
        switch (operation)
        {
            case IConversionOperation conversion: foreach (var p in Parts(conversion.Operand)) yield return p; break;
            case IBinaryOperation { OperatorKind: BinaryOperatorKind.Add } add: foreach (var p in Parts(add.LeftOperand).Concat(Parts(add.RightOperand))) yield return p; break;
            case IInterpolatedStringOperation interpolated:
                foreach (var part in interpolated.Parts)
                    yield return part switch
                    {
                        IInterpolatedStringTextOperation text => text.Text.ConstantValue.Value as string,
                        IInterpolationOperation { Expression.ConstantValue: { HasValue: true, Value: { } v } } => v.ToString(),
                        _ => null,
                    };
                break;
            default: yield return null; break;
        }
    }

    /// <summary>A type as a value: its simple name, or what an attribute or a static member of it gives.</summary>
    private static (string? Text, string? Why) FromType(ExtractionContext context, ITypeSymbol? type, Value value)
    {
        if (type is null or IErrorTypeSymbol or ITypeParameterSymbol) return (null, "the type is not known here");
        if (value.Via is not { } via) return (type.Name, null);
        var position = via["argument"]?.GetValue<int>() ?? 0;
        var property = via["property"]?.GetValue<string>();
        if (via["attribute"]?.GetValue<string>() is { } attribute)
        {
            var found = type.GetAttributes().FirstOrDefault(a => a.AttributeClass is { } c && (Conventions.Matches(c, attribute) || Conventions.Matches(c, attribute + "Attribute")));
            if (found is null) return (null, $"{type.Name} has no {attribute} attribute");
            var argument = property is not null ? found.NamedArguments.FirstOrDefault(n => n.Key == property).Value.Value : found.ConstructorArguments.ElementAtOrDefault(position).Value;
            return argument is string text ? (text, null) : (null, "the attribute argument is not a constant string");
        }
        var name = via["member"]!.GetValue<string>();
        var member = BaseTypes(type).SelectMany(t => t.GetMembers(name)).FirstOrDefault(m => m.IsStatic);
        if (member is null) return (null, $"{type.Name} has no static member {name}");
        if (member is IFieldSymbol { HasConstantValue: true, ConstantValue: string constant }) return (constant, null);
        var initializer = member.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() switch
        {
            VariableDeclaratorSyntax v => v.Initializer?.Value,
            PropertyDeclarationSyntax p => p.Initializer?.Value ?? p.ExpressionBody?.Expression,
            _ => null,
        };
        if (initializer is null) return (null, $"{type.Name}.{name} has no initializer in the repository");
        var source = initializer is BaseObjectCreationExpressionSyntax { ArgumentList: { } list } ? list.Arguments.ElementAtOrDefault(position)?.Expression : initializer;
        // A type of another project belongs to another compilation, whose constants this one cannot evaluate: its literals are still read.
        var resolved = source is LiteralExpressionSyntax { Token.Value: string literal } ? literal
            : source is not null && context.Compilation.ContainsSyntaxTree(source.SyntaxTree) ? Text(context.Model(source.SyntaxTree), source) : null;
        return resolved is not null ? (resolved, null) : (null, $"{type.Name}.{name} is not a constant string, nor created with one");
    }
}
