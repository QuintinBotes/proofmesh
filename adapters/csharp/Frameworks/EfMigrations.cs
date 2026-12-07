using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using static Proofmesh.Adapter.CSharp.Frameworks;

namespace Proofmesh.Adapter.CSharp;

/// <summary>
/// Schema facts from EF Core migrations (#609): the <c>Up</c> method of a class whose parameter is a <c>MigrationBuilder</c>. Each call on the builder
/// (CreateTable, AddColumn, DropColumn, RenameColumn, AlterColumn, CreateIndex, DropIndex, AddForeignKey, DropForeignKey, AddPrimaryKey, DropTable,
/// RenameTable) and each column or constraint a CreateTable declares is a change to a table, in the shape the SQL and Alembic readers give
/// (<c>references</c> from the file, rule <c>migration</c>); a column, index, foreign key or primary key is also a symbol named <c>table.member</c>.
/// Read from syntax, so it needs no EF package; a name that is not a string literal, a lambda or <c>new[] { ... }</c> of them is skipped. The migration's
/// place in the order is the digits that begin its <c>[Migration("20240101000000_Name")]</c> id. <c>Down</c> is not read. A <c>Sql(...)</c> call is passed to the core to read as DDL (#659). An index is concurrent when an <c>.Annotation("...:Online" or "...:CreatedConcurrently", true)</c> is chained to it, and an added column has a default when it names <c>defaultValue</c>, <c>defaultValueSql</c> or <c>computedColumnSql</c> or carries an identity annotation (#666).
/// </summary>
public sealed class EfMigrations : IExtractor, IGathers
{
    public string Id => "ef_migrations";

    // Each change is held until every project has been read, so the table a migration alters is found whichever file, project or extractor declares it (#659).
    private readonly List<(ExtractionContext Context, string Table, FactRelationship Relationship)> pending = [];

    // The positional parameters of each builder method, for the call that does not name its arguments.
    private static readonly Dictionary<string, string[]> Parameters = new()
    {
        ["CreateTable"] = ["name", "columns", "schema"], ["DropTable"] = ["name", "schema"], ["RenameTable"] = ["name", "schema", "newName"],
        ["AddColumn"] = ["name", "table", "type"], ["DropColumn"] = ["name", "table"], ["RenameColumn"] = ["name", "table", "newName"], ["AlterColumn"] = ["name", "table"],
        ["CreateIndex"] = ["name", "table", "column"], ["DropIndex"] = ["name", "table"],
        ["AddForeignKey"] = ["name", "table", "column", "principalTable"], ["DropForeignKey"] = ["name", "table"],
        ["AddPrimaryKey"] = ["name", "table", "column"], ["DropPrimaryKey"] = ["name", "table"],
    };

    public void Extract(ExtractionContext context)
    {
        foreach (var tree in context.VisitTrees())
        {
            if (context.PathOf(tree) is not { } path) continue;
            foreach (var type in tree.GetRoot().DescendantNodes().OfType<ClassDeclarationSyntax>())
            {
                var up = type.Members.OfType<MethodDeclarationSyntax>().FirstOrDefault(m => m.Identifier.ValueText == "Up" && m.ParameterList.Parameters is [{ Type: { } t }] && t.ToString().EndsWith("MigrationBuilder", StringComparison.Ordinal));
                if (up is null) continue;
                var builder = up.ParameterList.Parameters[0].Identifier.ValueText;
                var id = type.AttributeLists.SelectMany(l => l.Attributes).FirstOrDefault(a => a.Name.ToString() is "Migration" or "MigrationAttribute")?.ArgumentList?.Arguments.FirstOrDefault()?.Expression is LiteralExpressionSyntax l2 ? l2.Token.ValueText : null;
                var digits = id is null ? "" : new string(id.TakeWhile(char.IsAsciiDigit).ToArray());
                var emit = new Emit(context, path, digits, id, pending);
                foreach (var call in up.DescendantNodes().OfType<InvocationExpressionSyntax>())
                    if (call.Expression is MemberAccessExpressionSyntax { Expression: IdentifierNameSyntax r, Name: var name } && r.Identifier.ValueText == builder)
                    {
                        if (name.Identifier.ValueText == "Sql") RawSql(context, emit, call);
                        else if (Parameters.ContainsKey(name.Identifier.ValueText)) Read(emit, call, name.Identifier.ValueText);
                    }
            }
        }
    }

    /// <summary>A change to a table the run declares a symbol for (from a CreateTable, or the model a DbContext maps) is a resolved edge to it; any other stays unresolved and is matched by the table's name.</summary>
    /// <summary>The table changes of migrations, which relate nothing without one (#1196).</summary>
    public IEnumerable<(bool Live, object State)> Parts => [(pending.Count > 0, pending)];

    public void Finish()
    {
        var tables = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (context, _, _) in pending.Take(1)) foreach (var id in context.Declared("table")) tables.TryAdd(id["fw#table#".Length..], id);
        foreach (var (context, table, relationship) in pending)
            context.AddRelationship(tables.TryGetValue(table, out var id) ? relationship with { Resolution = "resolved", Target = FactRef.Sym(id), Reason = null } : relationship);
        pending.Clear();
    }

    private sealed class Emit(ExtractionContext context, string path, string version, string? revision, List<(ExtractionContext Context, string Table, FactRelationship Relationship)> pending)
    {
        private int seq;
        private readonly HashSet<string> symbols = new(StringComparer.Ordinal);

        public void Op(SyntaxNode at, string op, string table, Action<Dictionary<string, string>>? more = null)
        {
            var detail = new Dictionary<string, string> { ["rule"] = "migration", ["source"] = "ef", ["op"] = op, ["table"] = table, ["seq"] = (seq++).ToString(System.Globalization.CultureInfo.InvariantCulture), ["name"] = table };
            more?.Invoke(detail);
            if (version.Length > 0) detail["version"] = version;
            if (revision is not null) detail["revision"] = revision;
            if (op == "create_table") context.Declare("table", table, at, table.Split('.')[^1]);
            pending.Add((context, table, new FactRelationship("references", "framework_adapter", FactRef.OfFile(path), new FactSite(path, context.RangeOf(at)), "unresolved", Reason: "outside_capability", Detail: detail)));
        }

        public void Raw(SyntaxNode at, string? sql, string? offset)
        {
            var detail = new Dictionary<string, string> { ["rule"] = "migration_raw_sql", ["source"] = "ef" };
            if (sql is not null) detail["sql"] = sql; else detail["why"] = "the SQL given to migrationBuilder.Sql is not a compile-time constant string, so it is not read";
            if (offset is not null) detail["offset"] = offset;
            if (version.Length > 0) detail["version"] = version;
            if (revision is not null) detail["revision"] = revision;
            context.AddRelationship(new FactRelationship("references", "framework_adapter", FactRef.OfFile(path), new FactSite(path, context.RangeOf(at)), "unresolved", Reason: "outside_capability", Detail: detail));
        }

        public void Symbol(SyntaxNode at, string kind, string table, string name, string signature)
        {
            var qn = $"{table}.{name}";
            if (!symbols.Add($"{kind}\u0000{qn}")) return;
            context.AddSymbol(new FactSymbol($"{path}#{kind}#{qn}#{at.SpanStart}", path, kind, name, qn, context.RangeOf(at), signature));
        }
    }

    /// <summary>The most characters of raw SQL carried to the core, which reads it with the SQL reader.</summary>
    private const int MaxSql = 200_000;

    /// <summary>
    /// <c>migrationBuilder.Sql(sql)</c> (#659): this adapter cannot read SQL, so the compile-time value of the string (a literal, a joined literal, a constant) rides on an
    /// unresolved <c>references</c> of rule <c>migration_raw_sql</c>, and the core reads it as DDL and puts the changes on the migration's timeline. <c>offset</c> is where the
    /// string's text starts in the literal when it sits there unchanged (no escape); a string that is not a constant is left unresolved, with no <c>sql</c>.
    /// </summary>
    private static void RawSql(ExtractionContext context, Emit emit, InvocationExpressionSyntax call)
    {
        var args = call.ArgumentList.Arguments;
        var arg = args.FirstOrDefault(a => a.NameColon is null) ?? args.FirstOrDefault(a => a.NameColon?.Name.Identifier.ValueText == "sql");
        if (arg is null) return;
        var value = context.Compilation.GetSemanticModel(call.SyntaxTree).GetConstantValue(arg.Expression);
        string? sql = value.HasValue && value.Value is string v && v.Length <= MaxSql ? v : null;
        string? offset = null;
        if (sql is not null && arg.Expression is LiteralExpressionSyntax lit)
            offset = lit.Token.Text == $"\"{sql}\"" ? "1" : lit.Token.Text == $"@\"{sql}\"" ? "2" : null;
        emit.Raw(arg.Expression, sql, offset);
    }

    private static string? Str(ExpressionSyntax? e) => e switch
    {
        LiteralExpressionSyntax l when l.IsKind(SyntaxKind.StringLiteralExpression) => l.Token.ValueText,
        _ => null,
    };

    /// <summary>The column names a lambda (<c>x =&gt; x.A</c>, <c>x =&gt; new { x.A, x.B }</c>), a string, or an array of strings names.</summary>
    private static List<string>? Names(ExpressionSyntax? e)
    {
        switch (e)
        {
            case null: return null;
            case LambdaExpressionSyntax { Body: ExpressionSyntax body }: return Names(body);
            case MemberAccessExpressionSyntax m: return [m.Name.Identifier.ValueText];
            case AnonymousObjectCreationExpressionSyntax a: return a.Initializers.Select(i => (i.Expression as MemberAccessExpressionSyntax)?.Name.Identifier.ValueText ?? i.NameEquals?.Name.Identifier.ValueText).OfType<string>().ToList();
            case ImplicitArrayCreationExpressionSyntax { Initializer: var i }: return Strings(i.Expressions);
            case ArrayCreationExpressionSyntax { Initializer: { } i }: return Strings(i.Expressions);
            default: return Str(e) is { } s ? [s] : null;
        }
    }

    private static List<string>? Strings(IEnumerable<ExpressionSyntax> items) => items.Select(Str).ToList() is var l && l.All(x => x is not null) ? l.OfType<string>().ToList() : null;

    private static string Join(string? schema, string name) => schema is null ? name : $"{schema}.{name}";

    private static Dictionary<string, ExpressionSyntax> Arguments(InvocationExpressionSyntax call, string method)
    {
        var map = new Dictionary<string, ExpressionSyntax>(StringComparer.Ordinal);
        var order = Parameters.GetValueOrDefault(method, []);
        for (var i = 0; i < call.ArgumentList.Arguments.Count; i++)
        {
            var a = call.ArgumentList.Arguments[i];
            if (a.NameColon is { } n) map[n.Name.Identifier.ValueText] = a.Expression;
            else if (i < order.Length) map[order[i]] = a.Expression;
        }
        // The parameter that names the columns is `column` for one and `columns` for several.
        if (method != "CreateTable" && map.Remove("columns", out var cols)) map["column"] = cols;
        return map;
    }

    private static string? GenericType(InvocationExpressionSyntax call) => (call.Expression as MemberAccessExpressionSyntax)?.Name is GenericNameSyntax g ? g.TypeArgumentList.Arguments.FirstOrDefault()?.ToString() : null;

    private static void Read(Emit emit, InvocationExpressionSyntax call, string method)
    {
        var a = Arguments(call, method);
        var schema = a.TryGetValue("schema", out var s) ? Str(s) : null;
        var name = a.TryGetValue("name", out var n) ? Str(n) : null;
        var table = a.TryGetValue("table", out var t) ? Str(t) : null;
        string Qualified(string x) => Join(schema, x);
        List<string>? Cols() => Names(a.GetValueOrDefault("column"));
        switch (method)
        {
            case "CreateTable" when name is not null: CreateTable(emit, call, Qualified(name), a); break;
            case "DropTable" when name is not null: emit.Op(call, "drop_table", Qualified(name)); break;
            case "RenameTable" when name is not null && Str(a.GetValueOrDefault("newName")) is { } renamed: emit.Op(call, "rename_table", Qualified(name), d => d["to"] = renamed); break;
            case "AddColumn" when name is not null && table is not null:
                var type = Str(a.GetValueOrDefault("type")) ?? GenericType(call) ?? "";
                var nullable = a.GetValueOrDefault("nullable") is LiteralExpressionSyntax lit ? lit.IsKind(SyntaxKind.TrueLiteralExpression) : (bool?)null;
                // A default, a computed column or a generated value fills the rows that exist (#666); `defaultValue: null` fills nothing.
                var filled = new[] { "defaultValue", "defaultValueSql", "computedColumnSql" }.Any(k => a.TryGetValue(k, out var v) && !v.IsKind(SyntaxKind.NullLiteralExpression))
                    || Annotations(call).Any(x => x.Contains("Identity", StringComparison.Ordinal) || x.Contains("ValueGenerationStrategy", StringComparison.Ordinal) || x.Contains("Autoincrement", StringComparison.Ordinal));
                AddColumn(emit, call, Qualified(table), name, type, nullable ?? false, filled);
                break;
            case "DropColumn" when name is not null && table is not null: emit.Op(call, "drop_column", Qualified(table), d => d["column"] = name); break;
            case "RenameColumn" when name is not null && table is not null && Str(a.GetValueOrDefault("newName")) is { } to: emit.Op(call, "rename_column", Qualified(table), d => { d["column"] = name; d["to"] = to; }); break;
            case "AlterColumn" when name is not null && table is not null:
                emit.Op(call, "alter_column", Qualified(table), d =>
                {
                    d["column"] = name;
                    if ((Str(a.GetValueOrDefault("type")) ?? GenericType(call)) is { } ty) d["type"] = ty;
                    if (a.GetValueOrDefault("nullable") is LiteralExpressionSyntax b) d["nullable"] = b.IsKind(SyntaxKind.TrueLiteralExpression) ? "true" : "false";
                });
                break;
            case "CreateIndex" when name is not null && table is not null && Cols() is { } cols:
                Index(emit, call, Qualified(table), name, cols, a.GetValueOrDefault("unique") is LiteralExpressionSyntax u && u.IsKind(SyntaxKind.TrueLiteralExpression), Annotations(call, onlyTrue: true).Any(x => x.EndsWith(":Online", StringComparison.Ordinal) || x.EndsWith(":CreatedConcurrently", StringComparison.Ordinal)));
                break;
            case "DropIndex" when name is not null && table is not null: emit.Op(call, "drop_index", Qualified(table), d => d["constraint"] = name); break;
            case "AddForeignKey" when name is not null && table is not null && Cols() is { } fk && Str(a.GetValueOrDefault("principalTable")) is { } principal:
                ForeignKey(emit, call, Qualified(table), name, fk, principal, Names(a.GetValueOrDefault("principalColumn")) ?? []);
                break;
            case "DropForeignKey" or "DropPrimaryKey" when name is not null && table is not null: emit.Op(call, "drop_constraint", Qualified(table), d => d["constraint"] = name); break;
            case "AddPrimaryKey" when name is not null && table is not null && Cols() is { } pk: PrimaryKey(emit, call, Qualified(table), name, pk); break;
        }
    }

    /// <summary>The names of the <c>.Annotation("name", value)</c> calls chained onto a builder call (<c>SqlServer:Online</c>, <c>Npgsql:CreatedConcurrently</c>); with <paramref name="onlyTrue"/>, only those whose value is not the literal <c>false</c>.</summary>
    private static IEnumerable<string> Annotations(InvocationExpressionSyntax call, bool onlyTrue = false)
    {
        SyntaxNode node = call;
        while (node.Parent is MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Annotation" } m && m.Parent is InvocationExpressionSyntax chained)
        {
            var args = chained.ArgumentList.Arguments;
            if (args.Count > 0 && Str(args[0].Expression) is { } n && !(onlyTrue && args.Count > 1 && args[1].Expression.IsKind(SyntaxKind.FalseLiteralExpression))) yield return n;
            node = chained;
        }
    }

    private static void AddColumn(Emit emit, SyntaxNode at, string table, string column, string type, bool nullable, bool filled = false)
    {
        emit.Op(at, "add_column", table, d => { d["column"] = column; d["type"] = type; d["nullable"] = nullable ? "true" : "false"; if (filled) d["default"] = "true"; });
        emit.Symbol(at, "field", table, column, $"column {(type.Length > 0 ? type : "unknown")}{(nullable ? "" : " not null")}");
    }

    private static void Index(Emit emit, SyntaxNode at, string table, string name, List<string> columns, bool unique, bool concurrent = false)
    {
        emit.Op(at, "create_index", table, d => { d["constraint"] = name; d["columns"] = string.Join(", ", columns); if (unique) d["unique"] = "true"; if (concurrent) d["concurrent"] = "true"; });
        emit.Symbol(at, "property", table, name, $"{(unique ? "unique " : "")}index ({string.Join(", ", columns)})");
    }

    private static void ForeignKey(Emit emit, SyntaxNode at, string table, string name, List<string> columns, string principal, List<string> principalColumns)
    {
        emit.Op(at, "add_foreign_key", table, d => { d["constraint"] = name; d["columns"] = string.Join(", ", columns); d["ref_table"] = principal; d["ref_columns"] = string.Join(", ", principalColumns); });
        emit.Symbol(at, "property", table, name, $"foreign key ({string.Join(", ", columns)}) references {principal}{(principalColumns.Count > 0 ? $" ({string.Join(", ", principalColumns)})" : "")}");
    }

    private static void PrimaryKey(Emit emit, SyntaxNode at, string table, string name, List<string> columns)
    {
        emit.Op(at, "add_primary_key", table, d => { d["constraint"] = name; d["columns"] = string.Join(", ", columns); });
        emit.Symbol(at, "property", table, name, $"primary key ({string.Join(", ", columns)})");
    }

    private static void CreateTable(Emit emit, InvocationExpressionSyntax call, string table, Dictionary<string, ExpressionSyntax> a)
    {
        emit.Op(call, "create_table", table);
        if (a.GetValueOrDefault("columns") is LambdaExpressionSyntax { Body: AnonymousObjectCreationExpressionSyntax members })
            foreach (var member in members.Initializers)
            {
                var column = member.Expression.DescendantNodesAndSelf().OfType<InvocationExpressionSyntax>().FirstOrDefault(c => c.Expression is MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Column" });
                if (column is null || (member.NameEquals?.Name.Identifier.ValueText ?? (member.Expression as MemberAccessExpressionSyntax)?.Name.Identifier.ValueText) is not { } columnName) continue;
                var args = column.ArgumentList.Arguments;
                var type = args.FirstOrDefault(x => x.NameColon?.Name.Identifier.ValueText == "type") is { } ta ? Str(ta.Expression) : null;
                var nullable = args.FirstOrDefault(x => x.NameColon?.Name.Identifier.ValueText == "nullable")?.Expression is LiteralExpressionSyntax lit ? lit.IsKind(SyntaxKind.TrueLiteralExpression) : false;
                AddColumn(emit, member, table, columnName, type ?? GenericType(column) ?? "", nullable);
            }
        if (a.GetValueOrDefault("constraints") is LambdaExpressionSyntax { Body: var body })
            foreach (var c in body.DescendantNodesAndSelf().OfType<InvocationExpressionSyntax>().Where(c => c.Expression is MemberAccessExpressionSyntax))
            {
                var kind = ((MemberAccessExpressionSyntax)c.Expression).Name.Identifier.ValueText;
                var args = new Dictionary<string, ExpressionSyntax>(StringComparer.Ordinal);
                var order = kind switch { "PrimaryKey" or "UniqueConstraint" => new[] { "name", "column" }, "ForeignKey" => ["name", "column", "principalTable"], _ => [] };
                for (var i = 0; i < c.ArgumentList.Arguments.Count; i++)
                {
                    var arg = c.ArgumentList.Arguments[i];
                    if (arg.NameColon is { } nc) args[nc.Name.Identifier.ValueText] = arg.Expression; else if (i < order.Length) args[order[i]] = arg.Expression;
                }
                if (args.Remove("columns", out var cols)) args["column"] = cols;
                if (Str(args.GetValueOrDefault("name")) is not { } cname || Names(args.GetValueOrDefault("column")) is not { } names) continue;
                if (kind == "PrimaryKey") PrimaryKey(emit, c, table, cname, names);
                else if (kind == "UniqueConstraint") Index(emit, c, table, cname, names, true);
                else if (kind == "ForeignKey" && Str(args.GetValueOrDefault("principalTable")) is { } principal)
                {
                    if (args.Remove("principalColumns", out var pcols)) args["principalColumn"] = pcols;
                    ForeignKey(emit, c, table, cname, names, principal, Names(args.GetValueOrDefault("principalColumn")) ?? []);
                }
            }
    }
}
