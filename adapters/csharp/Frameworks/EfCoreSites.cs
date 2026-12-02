using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// ORM sites of Entity Framework (#612, #668): a LINQ chain over a DbSet (or over an IQueryable a repository method or property returns) that ends in a
/// materialising call or a foreach is a load; Add, Update, Remove, AddRange, ExecuteUpdate and ExecuteDelete on a DbSet or DbContext are writes, and a
/// property assigned on a tracked entity in a method that calls SaveChanges is an <c>assign</c> write. Each is a resolved <c>references</c> from the
/// enclosing declaration to the entity class (rule <c>efcore_site</c>); the columns are member names, mapped to column names by the query layer from the
/// entity's <c>maps_to</c> detail. Chains are followed through locals and their reassignments, and through LINQ query syntax.
/// A chain is read by call names, so it works when the EF package is missing and nothing binds, but the entity then has no <c>maps_to</c> (a DbSet that
/// does not bind maps no table) and the query layer lists nothing for it. A <c>Set&lt;Order&gt;()</c> a repository base wraps counts when its type argument is a class the repository declares, and is marked inferred when it did not bind. Not followed: a generic repository's own <c>Set&lt;T&gt;()</c> (its entity is known only at each closed type), a query handed
/// through a parameter, <c>Include</c>d tables, a column named in fluent configuration, and calls made from a method a loop calls.
/// The same chains over linq2db's <c>GetTable&lt;T&gt;()</c> and <c>ITable&lt;T&gt;</c> are read the same way (#801, rule <c>linq2db_site</c>); Insert, InsertOrReplace, Update and Delete on such a table or on a data connection are writes.
/// </summary>
public sealed class EfCoreSites : IExtractor
{
    public string Id => "efcore_sites";

    private static readonly HashSet<string> Many = ["ToList", "ToListAsync", "ToArray", "ToArrayAsync", "ToDictionary", "ToDictionaryAsync", "ToHashSet", "ToHashSetAsync", "ToLookup", "AsEnumerable", "AsAsyncEnumerable"];
    private static readonly HashSet<string> One = ["First", "FirstOrDefault", "FirstAsync", "FirstOrDefaultAsync", "Single", "SingleOrDefault", "SingleAsync", "SingleOrDefaultAsync", "Last", "LastOrDefault", "LastAsync", "LastOrDefaultAsync", "ElementAt", "ElementAtOrDefault", "Find", "FindAsync"];
    private static readonly HashSet<string> Aggregate = ["Any", "AnyAsync", "All", "AllAsync", "Count", "CountAsync", "LongCount", "LongCountAsync", "Sum", "SumAsync", "Min", "MinAsync", "Max", "MaxAsync", "Average", "AverageAsync", "Contains", "ContainsAsync"];
    private static readonly HashSet<string> Filters = ["Where", "OrderBy", "OrderByDescending", "ThenBy", "ThenByDescending"];
    private static readonly HashSet<string> Passes = ["Include", "ThenInclude", "AsNoTracking", "AsNoTrackingWithIdentityResolution", "AsTracking", "AsSplitQuery", "AsSingleQuery", "IgnoreQueryFilters", "TagWith", "Skip", "Distinct", "Reverse", "AsQueryable"];
    private static readonly HashSet<string> Iterations = ["ForEach", "ForEachAsync", "Select", "SelectMany", "Where", "Any", "All", "Aggregate"];

    // shortcut: a write is attributed the member names assigned anywhere in its method, not only on the entity it passes; split by variable if methods write two shapes of one entity.
    private static readonly Dictionary<string, string> Writes = new()
    {
        ["Add"] = "insert", ["AddAsync"] = "insert", ["AddRange"] = "insert", ["AddRangeAsync"] = "insert",
        ["Update"] = "update", ["UpdateRange"] = "update", ["Remove"] = "delete", ["RemoveRange"] = "delete",
    };

    private const string ByNameReason = "Set<T>() matched by name: the package is missing, so the call is not known to be DbContext.Set";
    private const string Linq2DbByNameReason = "matched by name beside a using of LinqToDB: the package is missing, so the call or type is not known to be linq2db's";
    private const string EfRule = "efcore_site", Linq2DbRule = "linq2db_site";

    // linq2db (#801) writes run when called, so each is saved; Update and Delete on a table chain take their columns from Set, Value and an object initializer.
    private static readonly Dictionary<string, string> Linq2DbWrites = new()
    {
        ["Insert"] = "insert", ["InsertAsync"] = "insert", ["InsertWithIdentity"] = "insert", ["InsertWithIdentityAsync"] = "insert", ["InsertWithInt32Identity"] = "insert", ["InsertWithInt64Identity"] = "insert",
        ["InsertOrReplace"] = "upsert", ["InsertOrReplaceAsync"] = "upsert", ["Update"] = "update", ["UpdateAsync"] = "update", ["Delete"] = "delete", ["DeleteAsync"] = "delete",
    };

    /// <summary>One link of a chain, in call order: the lambda parameter and bodies whose members it reads.</summary>
    private sealed record Op(string Name, string? Param = null, IReadOnlyList<SyntaxNode>? Bodies = null);
    private sealed record Chain(INamedTypeSymbol Entity, string Root, List<Op> Ops, bool ByName = false, string Rule = EfRule);

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            var model = context.Model(tree);
            foreach (var body in tree.GetRoot().DescendantNodes().Where(IsBody).Where(b => !b.Ancestors().Any(IsBody)))
                new Reader(context, model, body).Run();
        }
    }

    private static bool IsBody(SyntaxNode n) => n is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or { Parent: PropertyDeclarationSyntax or IndexerDeclarationSyntax, RawKind: (int)SyntaxKind.ArrowExpressionClause };

    private sealed class Reader(ExtractionContext context, SemanticModel model, SyntaxNode body)
    {
        private readonly Dictionary<string, SortedSet<string>> all = new(), tracked = new();
        private readonly Dictionary<string, SyntaxNode> firstTracked = new();
        private readonly Dictionary<string, INamedTypeSymbol> entities = new();
        private readonly HashSet<string> written = new(StringComparer.Ordinal);

        public void Run()
        {
            var nodes = body.DescendantNodes().ToList();
            var saves = nodes.OfType<InvocationExpressionSyntax>().Any(i => InvocationName(i) is "SaveChanges" or "SaveChangesAsync");
            Assignments(nodes);
            foreach (var node in nodes)
            {
                switch (node)
                {
                    case InvocationExpressionSyntax call: Invocation(call, saves); break;
                    case ForEachStatementSyntax loop when Peel(loop.Expression) is { } chain: Load(loop.Expression, chain, "foreach"); break;
                }
            }
            if (saves)
                foreach (var (id, columns) in tracked.Where(t => !written.Contains(t.Key)))
                    Emit(firstTracked[id], entities[id], "write", new() { ["call"] = "SaveChanges", ["kind"] = "assign", ["columns"] = Json(columns), ["saved"] = "true" });
        }

        /// <summary>Member names assigned in the body, by entity: object initializers and `x.P = v`; the second kind on a variable not created here is a tracked entity's.</summary>
        private void Assignments(List<SyntaxNode> nodes)
        {
            foreach (var node in nodes)
            {
                if (node is BaseObjectCreationExpressionSyntax { Initializer: { } init } creation && LocalEntity(model.GetTypeInfo(creation).Type) is { } created)
                    foreach (var a in init.Expressions.OfType<AssignmentExpressionSyntax>().Where(a => a.Left is IdentifierNameSyntax))
                        Note(all, created, ((IdentifierNameSyntax)a.Left).Identifier.ValueText);
                else if (node is AssignmentExpressionSyntax { Left: MemberAccessExpressionSyntax { Expression: not ThisExpressionSyntax } target } assign && EntityOf(target.Expression) is { } entity)
                {
                    var name = target.Name.Identifier.ValueText;
                    Note(all, entity, name);
                    if (!Fresh(target.Expression))
                    {
                        Note(tracked, entity, name);
                        firstTracked.TryAdd(Id(entity), assign);
                    }
                }
            }
        }

        private void Note(Dictionary<string, SortedSet<string>> into, INamedTypeSymbol entity, string name)
        {
            var id = Id(entity);
            entities[id] = entity;
            if (!into.TryGetValue(id, out var set)) into[id] = set = new(StringComparer.Ordinal);
            set.Add(name);
        }

        private string Id(INamedTypeSymbol entity) => context.LocalIdOf(entity)!;

        /// <summary>A variable declared with <c>new</c> in this body: its assignments fill an Add, they are not a tracked entity's.</summary>
        private bool Fresh(ExpressionSyntax e) => model.GetSymbolInfo(e).Symbol is ILocalSymbol { DeclaringSyntaxReferences: [var r] } && r.GetSyntax() is VariableDeclaratorSyntax { Initializer.Value: BaseObjectCreationExpressionSyntax };

        private void Invocation(InvocationExpressionSyntax call, bool saves)
        {
            var name = InvocationName(call);
            if (call.Expression is not MemberAccessExpressionSyntax access) return;
            if ((Many.Contains(name) || One.Contains(name) || Aggregate.Contains(name)) && Peel(access.Expression) is { } chain)
            {
                chain.Ops.Add(Predicate(name, call));
                Load(call, chain, name);
            }
            else if (Linq2DbWrites.TryGetValue(name, out var l2kind) && Linq2DbTarget(call, access) is { } hit)
                Write(call, hit.Entity, name, l2kind, true, hit.Columns, hit.ByName, Linq2DbRule);
            else if (Writes.TryGetValue(name, out var kind))
            {
                var rooted = Peel(access.Expression) is { Ops.Count: 0 } root ? root : null;
                var entity = rooted is not null ? rooted.Entity
                    : IsContext(model.GetTypeInfo(access.Expression).Type) && call.ArgumentList.Arguments.FirstOrDefault() is { } arg ? EntityOf(arg.Expression) ?? ElementEntity(arg.Expression) : null;
                if (entity is not null) Write(call, entity, name, kind, saves, null, rooted?.ByName == true);
            }
            else if (name is "ExecuteUpdate" or "ExecuteUpdateAsync" or "ExecuteDelete" or "ExecuteDeleteAsync" && Peel(access.Expression) is { } set)
            {
                var columns = call.DescendantNodes().OfType<InvocationExpressionSyntax>().Where(i => InvocationName(i) == "SetProperty" && i.ArgumentList.Arguments.FirstOrDefault()?.Expression is SimpleLambdaExpressionSyntax)
                    .Select(i => (i.ArgumentList.Arguments[0].Expression as SimpleLambdaExpressionSyntax)!.Body).OfType<MemberAccessExpressionSyntax>().Select(m => m.Name.Identifier.ValueText);
                Write(call, set.Entity, name, name.StartsWith("ExecuteUpdate", StringComparison.Ordinal) ? "update" : "delete", true, columns, set.ByName);
            }
        }

        /// <summary>The entity a linq2db write names and the columns it sets: a table chain (<c>t.Where(..).Delete()</c>, <c>t.Set(x =&gt; x.A, v).Update()</c>, <c>t.Insert(row)</c>) or <c>db.Insert(row)</c> on a data connection.</summary>
        private (INamedTypeSymbol Entity, IEnumerable<string>? Columns, bool ByName)? Linq2DbTarget(InvocationExpressionSyntax call, MemberAccessExpressionSyntax access)
        {
            if (Peel(access.Expression) is { Rule: Linq2DbRule } chain)
            {
                var set = call.DescendantNodes().OfType<InvocationExpressionSyntax>().Where(i => InvocationName(i) is "Set" or "Value" or "SetIf").Select(i => i.ArgumentList.Arguments.FirstOrDefault()?.Expression)
                    .OfType<SimpleLambdaExpressionSyntax>().Select(l => l.Body).OfType<MemberAccessExpressionSyntax>().Select(m => m.Name.Identifier.ValueText)
                    .Concat(call.ArgumentList.DescendantNodes().OfType<AssignmentExpressionSyntax>().Where(a => a.Left is IdentifierNameSyntax && a.Parent is InitializerExpressionSyntax).Select(a => ((IdentifierNameSyntax)a.Left).Identifier.ValueText)).ToList();
                return (chain.Entity, set.Count > 0 ? set : null, chain.ByName);
            }
            var context = Linq2DbContext(model.GetTypeInfo(access.Expression).Type);
            return context is not null && call.ArgumentList.Arguments.FirstOrDefault() is { } arg && EntityOf(arg.Expression) is { } entity ? (entity, null, context.TypeKind == TypeKind.Error) : null;
        }

        /// <summary>The data-connection type among the type's supertypes (an error type when the package did not bind), or null.</summary>
        private ITypeSymbol? Linq2DbContext(ITypeSymbol? type) => type is null ? null : Supertypes(type).FirstOrDefault(t => t.Name is "DataConnection" or "DataContext" or "IDataContext" && (t.TypeKind == TypeKind.Error ? ImportsLinq2Db() : InNamespace(t, "LinqToDB")));

        /// <summary>Whether the file (or an enclosing namespace) has a using of LinqToDB, the only sign of the package when it does not bind.</summary>
        private bool ImportsLinq2Db() => body.SyntaxTree.GetCompilationUnitRoot().Usings.Concat(body.Ancestors().OfType<BaseNamespaceDeclarationSyntax>().SelectMany(n => n.Usings))
            .Any(u => u.Name?.ToString().StartsWith("LinqToDB", StringComparison.Ordinal) == true);

        private void Write(SyntaxNode site, INamedTypeSymbol entity, string call, string kind, bool saves, IEnumerable<string>? columns, bool byName = false, string rule = EfRule)
        {
            written.Add(Id(entity));
            var named = columns ?? (kind == "delete" ? [] : all.GetValueOrDefault(Id(entity)) ?? []);
            var detail = new Dictionary<string, string> { ["call"] = call, ["kind"] = kind, ["columns"] = Json(named), ["saved"] = saves ? "true" : "false" };
            if (byName) detail["inferred"] = rule == EfRule ? ByNameReason : Linq2DbByNameReason;
            Emit(site, entity, "write", detail, rule);
        }

        private void Load(SyntaxNode site, Chain chain, string call)
        {
            var (shaped, bounded, unknown, whole) = (false, false, false, true);
            var select = new SortedSet<string>(StringComparer.Ordinal);
            var used = new SortedSet<string>(StringComparer.Ordinal);
            foreach (var op in chain.Ops)
            {
                var (names, bare) = Members(op);
                if (Filters.Contains(op.Name) || Aggregate.Contains(op.Name) || One.Contains(op.Name)) { if (!shaped) used.UnionWith(names); }
                else if (op.Name == "Select") { if (!shaped) { (whole, shaped) = (bare, true); select.UnionWith(names); } }
                else if (op.Name is "Take" or "TakeLast") bounded = true;
                else if (!Passes.Contains(op.Name) && !Many.Contains(op.Name)) (unknown, shaped) = (true, true);
            }
            var detail = new Dictionary<string, string> { ["call"] = call, ["root"] = chain.Root };
            if (!whole) detail["select"] = Json(select);
            if (used.Count > 0) detail["used"] = Json(used);
            if (Many.Contains(call) || call == "foreach") { if (!bounded && !unknown) detail["unbounded"] = "true"; }
            if (chain.ByName) detail["inferred"] = chain.Rule == EfRule ? ByNameReason : Linq2DbByNameReason;
            if (InLoop(site)) detail["in_loop"] = "true";
            if (Returned(site)) detail["returned"] = "true";
            Emit(site, chain.Entity, "load", detail, chain.Rule);
        }

        private void Emit(SyntaxNode site, INamedTypeSymbol entity, string kind, Dictionary<string, string> detail, string rule = EfRule)
        {
            if (context.OwnerOf(site) is not { } owner || context.LocalIdOf(entity) is not { } id || InQuery(site)) return;
            detail["rule"] = rule;
            detail["site"] = kind;
            context.Relate("references", owner, site, id, detail);
        }

        /// <summary>The members of the lambda parameter an op reads, and whether the parameter itself is used whole.</summary>
        private static (List<string> Names, bool Bare) Members(Op op)
        {
            var names = new List<string>();
            var bare = false;
            foreach (var node in (op.Bodies ?? []).SelectMany(b => b.DescendantNodesAndSelf()))
            {
                if (node is not IdentifierNameSyntax id || id.Identifier.ValueText != op.Param) continue;
                if (id.Parent is MemberAccessExpressionSyntax m && m.Expression == id) names.Add(m.Name.Identifier.ValueText);
                else if (id.Parent is not MemberAccessExpressionSyntax { Name: var n } || n != id) bare = true;
            }
            return (names, bare);
        }

        /// <summary>A materialising call or an operator, with the lambda it takes.</summary>
        private static Op Predicate(string name, InvocationExpressionSyntax call) =>
            call.ArgumentList.Arguments.Select(a => a.Expression).OfType<LambdaExpressionSyntax>().FirstOrDefault() is { } lambda
                ? new Op(name, lambda is SimpleLambdaExpressionSyntax s ? s.Parameter.Identifier.ValueText : (lambda as ParenthesizedLambdaExpressionSyntax)?.ParameterList.Parameters.FirstOrDefault()?.Identifier.ValueText, [lambda.Body])
                : new Op(name);

        /// <summary>The DbSet or queryable a chain starts at, with the operators applied to it, or null when the expression is not such a chain.</summary>
        private Chain? Peel(ExpressionSyntax e, int depth = 0)
        {
            while (e is ParenthesizedExpressionSyntax or AwaitExpressionSyntax)
                e = e is ParenthesizedExpressionSyntax p ? p.Expression : ((AwaitExpressionSyntax)e).Expression;
            if (depth > 8) return null;
            if (RootOf(e) is { } root) return new Chain(root.Entity, root.Name, [], root.ByName, root.Rule);
            switch (e)
            {
                case InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax access } call when !Many.Contains(InvocationName(call)) && !One.Contains(InvocationName(call)) && !Aggregate.Contains(InvocationName(call)):
                    if (Peel(access.Expression, depth + 1) is not { } inner) return null;
                    inner.Ops.Add(Predicate(InvocationName(call), call));
                    return inner;
                case QueryExpressionSyntax query when Peel(query.FromClause.Expression, depth + 1) is { } chain:
                    var range = query.FromClause.Identifier.ValueText;
                    foreach (var clause in query.Body.Clauses)
                        chain.Ops.Add(clause switch
                        {
                            WhereClauseSyntax w => new Op("Where", range, [w.Condition]),
                            OrderByClauseSyntax o => new Op("OrderBy", range, o.Orderings.Select(x => (SyntaxNode)x.Expression).ToList()),
                            _ => new Op("?"),
                        });
                    chain.Ops.Add(query.Body.SelectOrGroup switch
                    {
                        SelectClauseSyntax { Expression: IdentifierNameSyntax { Identifier.ValueText: var v } } when v == range => new Op("AsQueryable"),
                        SelectClauseSyntax s => new Op("Select", range, [s.Expression]),
                        _ => new Op("GroupBy"),
                    });
                    if (query.Body.Continuation is not null) chain.Ops.Add(new Op("?"));
                    return chain;
                case IdentifierNameSyntax when model.GetSymbolInfo(e).Symbol is ILocalSymbol { DeclaringSyntaxReferences: [var r] } local && r.GetSyntax() is VariableDeclaratorSyntax { Initializer.Value: { } init }:
                    // A reassigned local contributes the operators of every value it takes, so a Take on one branch bounds the load.
                    if (Peel(init, depth + 1) is not { } start) return null;
                    foreach (var assign in body.DescendantNodes().OfType<AssignmentExpressionSyntax>().Where(a => a.Left is IdentifierNameSyntax && SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(a.Left).Symbol, local)))
                        if (Peel(assign.Right, depth + 1) is { } more) start.Ops.AddRange(more.Ops);
                    return start;
                default: return null;
            }
        }

        /// <summary>An expression that is a DbSet, or an IQueryable a repository declares, with its entity: by type when it binds, else by name.</summary>
        private (INamedTypeSymbol Entity, string Name, bool ByName, string Rule)? RootOf(ExpressionSyntax e)
        {
            var type = model.GetTypeInfo(e).Type;
            var name = e switch { MemberAccessExpressionSyntax m => m.Name.Identifier.ValueText, SimpleNameSyntax n => n.Identifier.ValueText, InvocationExpressionSyntax i => InvocationName(i), _ => "" };
            if (type is INamedTypeSymbol { Name: "DbSet" or "IDbSet", TypeArguments: [var arg] } && LocalEntity(arg) is { } set) return (set, name, false, EfRule);
            // Without the package nothing binds: `db.Set<Order>()` or a repository's own `Set<Order>()` names its entity in the call. The call is matched by name
            // and says so; a type argument that is a type parameter (a generic repository's own `Set<T>()`) names no entity and is not followed.
            var generic = (e as InvocationExpressionSyntax)?.Expression is { } callee ? callee as GenericNameSyntax ?? (callee as MemberAccessExpressionSyntax)?.Name as GenericNameSyntax : null;
            if (type is null or IErrorTypeSymbol && generic is { Identifier.ValueText: "Set", TypeArgumentList.Arguments: [var typeArgument] } && LocalEntity(model.GetTypeInfo(typeArgument).Type) is { } named) return (named, "Set", true, EfRule);
            if (type is INamedTypeSymbol { Name: "IQueryable" or "IOrderedQueryable", TypeArguments: [var element] } && model.GetSymbolInfo(e).Symbol is { } symbol && context.LocalIdOf(symbol) is not null && LocalEntity(element) is { } queried)
                return (queried, name, false, EfRule);
            // linq2db (#801): db.GetTable<T>() and an ITable<T> member. Unbound, an ITable<T> or a GetTable<T>() naming a declared entity is matched by name beside a using of LinqToDB.
            if (type is INamedTypeSymbol { Name: "ITable" or "Table", TypeArguments: [var table] } linq && LocalEntity(table) is { } mapped
                && (linq.TypeKind == TypeKind.Error ? ImportsLinq2Db() : InNamespace(linq, "LinqToDB"))) return (mapped, name, linq.TypeKind == TypeKind.Error, Linq2DbRule);
            if (type is null or IErrorTypeSymbol && generic is { Identifier.ValueText: "GetTable", TypeArgumentList.Arguments: [var tableArgument] } && ImportsLinq2Db() && LocalEntity(model.GetTypeInfo(tableArgument).Type) is { } got)
                return (got, "GetTable", true, Linq2DbRule);
            return null;
        }

        /// <summary>The entity a value of this type is, when the repository declares the class.</summary>
        private INamedTypeSymbol? LocalEntity(ITypeSymbol? type) => type is INamedTypeSymbol { TypeKind: TypeKind.Class } t && context.LocalIdOf(t) is not null ? t : null;

        /// <summary>The entity an expression holds one row of: by its type, else the single row a chain over a DbSet loaded into a local.</summary>
        private INamedTypeSymbol? EntityOf(ExpressionSyntax e)
        {
            if (LocalEntity(model.GetTypeInfo(e).Type) is { } typed) return typed;
            if (e is IdentifierNameSyntax && model.GetSymbolInfo(e).Symbol is ILocalSymbol { DeclaringSyntaxReferences: [var r] } && r.GetSyntax() is VariableDeclaratorSyntax { Initializer.Value: { } init })
            {
                while (init is ParenthesizedExpressionSyntax or AwaitExpressionSyntax)
                    init = init is ParenthesizedExpressionSyntax p ? p.Expression : ((AwaitExpressionSyntax)init).Expression;
                if (init is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax access } call && One.Contains(InvocationName(call)) && Peel(access.Expression) is { } chain && chain.Ops.All(o => o.Name != "Select")) return chain.Entity;
            }
            return null;
        }

        /// <summary>The entity of the items of a collection argument (<c>AddRange(list)</c>), when its element type binds.</summary>
        private INamedTypeSymbol? ElementEntity(ExpressionSyntax e) => model.GetTypeInfo(e).Type is INamedTypeSymbol { TypeArguments: [var element] } ? LocalEntity(element) : null;

        private static bool IsContext(ITypeSymbol? type) => BaseTypes(type).Any(t => t.Name is "DbContext");

        /// <summary>Whether the site is inside a lambda of another query, which becomes part of that query's SQL and is not a statement of its own.</summary>
        private bool InQuery(SyntaxNode site) =>
            site.Ancestors().TakeWhile(n => n != body.Parent).Any(n => n is AnonymousFunctionExpressionSyntax && n.Parent is ArgumentSyntax { Parent.Parent: InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax receiver } } && Peel(receiver.Expression) is not null);

        /// <summary>Whether the site runs more than once in its method: inside a loop body, or a callback an iteration method takes (not the lambda of a query over a DbSet, which becomes SQL).</summary>
        private bool InLoop(SyntaxNode site)
        {
            SyntaxNode child = site;
            for (var n = site.Parent; n is not null && n != body.Parent; child = n, n = n.Parent)
            {
                if (n is ForStatementSyntax or WhileStatementSyntax or DoStatementSyntax or ForEachStatementSyntax && (n is not CommonForEachStatementSyntax f || f.Statement == child)) return true;
                if (n is AnonymousFunctionExpressionSyntax && n.Parent is ArgumentSyntax { Parent.Parent: InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax receiver } call } && Iterations.Contains(InvocationName(call)) && Peel(receiver.Expression) is null) return true;
            }
            return false;
        }

        /// <summary>Whether the result is returned, directly or through the variable it is assigned to.</summary>
        private bool Returned(SyntaxNode site)
        {
            SyntaxNode n = site;
            while (n.Parent is ParenthesizedExpressionSyntax or AwaitExpressionSyntax) n = n.Parent;
            if (n.Parent is ReturnStatementSyntax or ArrowExpressionClauseSyntax) return true;
            return n.Parent is EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax declarator }
                && body.DescendantNodes().OfType<ReturnStatementSyntax>().Any(r => r.Expression is IdentifierNameSyntax id && id.Identifier.ValueText == declarator.Identifier.ValueText);
        }

        private static string Json(IEnumerable<string> names) => JsonSerializer.Serialize(names.Distinct(StringComparer.Ordinal));
    }
}
