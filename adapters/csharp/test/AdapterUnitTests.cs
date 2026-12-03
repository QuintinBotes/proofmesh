using System.Text;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;
using Xunit;

namespace Proofmesh.Adapter.CSharp.Tests;

public class AdapterUnitTests
{
    [Fact]
    public void Ranges_are_utf8_byte_offsets_after_a_byte_order_mark_and_non_ascii_text()
    {
        var bytes = Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes("// é😀\nclass A {}\n")).ToArray();
        var tree = CSharpSyntaxTree.ParseText(SourceText.From(bytes, bytes.Length, Encoding.UTF8, canBeEmbedded: false));
        var index = new DeclarationIndex();
        index.AddTree(tree, "a.cs", bytes);
        var declaration = tree.GetRoot().DescendantNodes().OfType<ClassDeclarationSyntax>().Single();

        var range = index.RangeOf(tree, declaration.Span);

        Assert.Equal(new FactRange(13, 23, 2, 2), range);
        Assert.Equal("class A {}", Encoding.UTF8.GetString(bytes[range.StartByte..range.EndByte]));
    }

    [Fact]
    public void A_file_using_a_type_declared_in_another_file_imports_it_in_the_same_namespace_too()
    {
        var sources = new Dictionary<string, string> { ["a.cs"] = "namespace N { public class A {} }", ["b.cs"] = "namespace N { public class B : A {} }", ["c.cs"] = "namespace N { public class C {} }", ["d.cs"] = "using N.M; namespace O { class D {} }", ["e.cs"] = "namespace N.M { public class E {} }" };
        var trees = sources.Select(kv => CSharpSyntaxTree.ParseText(kv.Value, path: kv.Key)).ToList();
        var compilation = Microsoft.CodeAnalysis.CSharp.CSharpCompilation.Create("t", trees, [Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(typeof(object).Assembly.Location)]);
        var index = new DeclarationIndex();
        foreach (var tree in trees) index.AddTree(tree, tree.FilePath, Encoding.UTF8.GetBytes(sources[tree.FilePath]));
        foreach (var tree in trees) index.IndexDeclarations(compilation.GetSemanticModel(tree), tree);

        var imports = trees.SelectMany(tree => Extractor.Relationships(compilation.GetSemanticModel(tree), tree, index, false).Relationships)
            .Where(r => r.Type == "imports").Select(r => (r.Source.File, r.Target?.File)).ToList();

        Assert.Equal([("b.cs", "a.cs"), ("d.cs", "a.cs"), ("d.cs", "b.cs"), ("d.cs", "c.cs"), ("d.cs", "e.cs")], imports.Order().ToList());
    }

    [Fact]
    public void The_parts_of_a_partial_class_are_one_symbol_that_holds_the_members_of_every_part()
    {
        var sources = new Dictionary<string, string> { ["A.cs"] = "namespace Demo { public partial class Ctx { public void One() {} } }", ["B.cs"] = "namespace Demo { public partial class Ctx { public void Two() {} } }", ["Program.cs"] = "namespace Demo { class P { void M() { var c = new Ctx(); c.One(); c.Two(); } } }" };
        var trees = sources.Select(kv => CSharpSyntaxTree.ParseText(kv.Value, path: kv.Key)).ToList();
        var compilation = Microsoft.CodeAnalysis.CSharp.CSharpCompilation.Create("t", trees, [Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(typeof(object).Assembly.Location)]);
        var index = new DeclarationIndex();
        foreach (var tree in trees) index.AddTree(tree, tree.FilePath, Encoding.UTF8.GetBytes(sources[tree.FilePath]));
        foreach (var tree in trees) index.IndexDeclarations(compilation.GetSemanticModel(tree), tree);

        var ctx = index.SymbolsByPath.Values.SelectMany(l => l).Where(s => s.Kind == "class" && s.QualifiedName == "Demo.Ctx").ToList();
        var partTwo = trees.Single(t => t.FilePath == "B.cs").GetRoot().DescendantNodes().OfType<ClassDeclarationSyntax>().Single();

        Assert.Single(ctx);
        Assert.Equal(ctx[0].LocalId, index.OwnerOf(partTwo.Members[0]));
    }

    // FR3405: a base list's types are references; and compiler evidence for FR3406: Roslyn binds a generic instance to the generic overload.
    [Fact]
    public void A_base_list_names_a_reference_to_each_type_it_lists_and_a_call_of_a_generic_instance_binds_to_the_generic_overload()
    {
        var source = "namespace N { public interface IP { void Publish(object o); void Publish<T>(T o) where T : class; } public interface IM : IP { } public class M : IM { public void Publish(object o) {} public void Publish<T>(T o) where T : class {} } class U { void Run(IM m, object boxed) { m.Publish(new U()); m.Publish(boxed); } } }";
        var tree = CSharpSyntaxTree.ParseText(source, path: "a.cs");
        var compilation = Microsoft.CodeAnalysis.CSharp.CSharpCompilation.Create("t", [tree], [Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(typeof(object).Assembly.Location)]);
        var index = new DeclarationIndex();
        index.AddTree(tree, "a.cs", Encoding.UTF8.GetBytes(source));
        index.IndexDeclarations(compilation.GetSemanticModel(tree), tree);

        var rels = Extractor.Relationships(compilation.GetSemanticModel(tree), tree, index, false).Relationships;
        var name = (FactRef? r) => index.SymbolsByPath["a.cs"].Single(s => s.LocalId == r?.Symbol).QualifiedName;

        // IM extends IP and M implements IM: each is a reference as well as a heritage edge, so asking who uses the interface lists the type that extends it.
        var references = rels.Where(r => r.Type == "references").Select(r => (name(r.Source), name(r.Target))).ToList();
        Assert.Contains(("N.IM", "N.IP"), references);
        Assert.Contains(("N.M", "N.IM"), references);
        // Roslyn binds `Publish(new U())` to Publish<U> and `Publish(boxed)` to the object overload, which a compiler index may report as one method.
        var calls = rels.Where(r => r.Type == "calls" && r.Source.Symbol is not null && name(r.Source) == "N.U.Run").OrderBy(r => r.Site.Range.StartByte).ToList();
        var targets = calls.Where(r => r.Target?.Symbol is not null).Select(r => index.SymbolsByPath["a.cs"].Single(s => s.LocalId == r.Target!.Symbol)).Where(t => t.Name == "Publish").ToList();
        Assert.Equal(2, targets.Count);
        Assert.NotEqual(targets[0].LocalId, targets[1].LocalId);
        Assert.All(targets, t => Assert.Equal("N.IP.Publish", t.QualifiedName));
    }

    [Fact]
    public void Project_files_are_read_statically_with_inherited_and_central_settings()
    {
        var files = new Dictionary<string, string>
        {
            ["Directory.Build.props"] = "<Project><PropertyGroup><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>",
            ["Directory.Packages.props"] = "<Project><ItemGroup><PackageVersion Include=\"Contoso.Client\" Version=\"1.2.3\" /></ItemGroup></Project>",
            ["src/App/App.csproj"] = """
                <Project Sdk="Microsoft.NET.Sdk.Web">
                  <ItemGroup>
                    <ProjectReference Include="..\Lib\.\Lib.csproj" />
                    <PackageReference Include="Contoso.Client" />
                    <Compile Remove="Generated\**" />
                  </ItemGroup>
                </Project>
                """,
        };

        var project = StaticProject.Read("/repo", "src/App/App.csproj", files);

        Assert.Equal(("App", true, true), (project.AssemblyName, project.Web, project.ImplicitUsings));
        Assert.Equal(["src/Lib/Lib.csproj"], project.ProjectReferences);
        Assert.Equal([("Contoso.Client", (string?)null)], project.PackageReferences);
        Assert.Equal(["Generated/**"], project.CompileRemoves);
        Assert.Equal("1.2.3", StaticProject.CentralVersions(project.Directory, files)["Contoso.Client"]);
    }

    [Fact]
    public void A_version_override_wins_over_the_central_version_and_using_items_become_global_usings()
    {
        var files = new Dictionary<string, string>
        {
            ["Directory.Packages.props"] = "<Project><ItemGroup><PackageVersion Include=\"Contoso.Test\" Version=\"4.0.0\" /></ItemGroup></Project>",
            ["src/T/T.csproj"] = """
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>
                  <ItemGroup>
                    <PackageReference Include="Contoso.Test" VersionOverride="3.1.0" />
                    <Using Include="Contoso.Test.Framework" />
                    <Using Include="Contoso.Test.Legacy.ClassicAssert" Alias="Assert" />
                    <Using Include="System.Math" Static="true" />
                    <Using Remove="System.Net.Http" />
                  </ItemGroup>
                </Project>
                """,
        };

        var project = StaticProject.Read("/repo", "src/T/T.csproj", files);
        Assert.Equal([("Contoso.Test", (string?)"3.1.0")], project.PackageReferences);
        var usings = NoExecutionLoader.GlobalUsings(project).Split('\n');
        Assert.Contains("global using global::Contoso.Test.Framework;", usings);
        Assert.Contains("global using Assert = global::Contoso.Test.Legacy.ClassicAssert;", usings);
        Assert.Contains("global using static global::System.Math;", usings);
        Assert.Contains("global using global::System.Linq;", usings);
        Assert.DoesNotContain("global using global::System.Net.Http;", usings);
    }

    [Fact]
    public void A_cached_package_without_compile_assemblies_is_present_and_a_framework_only_library_is_read()
    {
        var root = Directory.CreateTempSubdirectory("pm-nuget-").FullName;
        void Package(string id, string version, string? lib = null)
        {
            var dir = Path.Combine(root, id, version);
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, $"{id}.{version}.nupkg.sha512"), "c2hh");
            if (lib is not null) { Directory.CreateDirectory(Path.Combine(dir, "lib", lib)); File.WriteAllBytes(Path.Combine(dir, "lib", lib, $"{id}.dll"), []); }
        }
        Package("contoso.analyzers", "1.0.0");
        Package("contoso.legacy", "2.0.0", "net45");
        var before = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", root);
        try
        {
            Assert.Equal((true, 0), (Toolchain.InCache("Contoso.Analyzers", "1.0.0"), Toolchain.PackageAssemblies("Contoso.Analyzers", "1.0.0").Count()));
            Assert.Equal("nuget:Contoso.Analyzers/1.0.0 sha512:c2hh", Toolchain.PackageInput("Contoso.Analyzers", "1.0.0"));
            Assert.Single(Toolchain.PackageAssemblies("Contoso.Legacy", "2.0.0"));
            Assert.False(Toolchain.InCache("Contoso.Absent", "1.0.0"));
            File.WriteAllText(Path.Combine(root, "contoso.legacy", "2.0.0", "contoso.legacy.nuspec"), """
                <package><metadata><dependencies>
                  <group targetFramework=".NETFramework4.5"><dependency id="Old.Only" version="1.0.0" /></group>
                  <group targetFramework=".NETStandard2.0"><dependency id="Contoso.Logging" version="[8.0.0, )" /><dependency id="Contoso.Options" version="(7.0.1,9.0.0]" /></group>
                </dependencies></metadata></package>
                """);
            Assert.Equal([("Contoso.Logging", (string?)"8.0.0"), ("Contoso.Options", (string?)"7.0.1")], Toolchain.PackageDependencies("Contoso.Legacy", "2.0.0"));
            File.WriteAllText(Path.Combine(root, "contoso.analyzers", "1.0.0", "contoso.analyzers.nuspec"), "<package><metadata><dependencies><dependency id=\"Flat.Dep\" version=\"2.1.0\" /></dependencies></metadata></package>");
            Assert.Equal([("Flat.Dep", (string?)"2.1.0")], Toolchain.PackageDependencies("Contoso.Analyzers", "1.0.0"));
            Assert.Empty(Toolchain.PackageDependencies("Contoso.Absent", "1.0.0"));
            Assert.Equal("nuget:Contoso.Absent/1.0.0 missing", Toolchain.PackageInput("Contoso.Absent", "1.0.0"));
        }
        finally
        {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", before);
        }
    }

    [Fact]
    public void A_reference_is_named_by_its_assembly_so_a_dotted_project_name_is_not_cut_at_its_last_dot()
    {
        var project = Microsoft.CodeAnalysis.CSharp.CSharpCompilation.Create("Contoso.Shared.Library").ToMetadataReference();
        Assert.Equal("Contoso.Shared.Library", NoExecutionLoader.AssemblyNameOf(project));
        var file = Microsoft.CodeAnalysis.MetadataReference.CreateFromFile(typeof(object).Assembly.Location);
        Assert.Equal(Path.GetFileNameWithoutExtension(typeof(object).Assembly.Location), NoExecutionLoader.AssemblyNameOf(file));
    }

    [Fact]
    public void A_package_reference_written_with_an_msbuild_property_is_an_unevaluated_input_not_a_missing_one()
    {
        var files = new Dictionary<string, string>
        {
            ["Directory.Packages.props"] = "<Project><ItemGroup><PackageVersion Include=\"$(CoveragePackage).Core\" Version=\"$(CoverageVersion)\" /></ItemGroup></Project>",
            ["src/App/App.csproj"] = "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><PackageReference Include=\"$(CoveragePackage).Core\" /></ItemGroup></Project>",
            ["src/App/A.cs"] = "class A {}",
        };
        var root = Directory.CreateTempSubdirectory("pm-unevaluated-").FullName;
        Directory.CreateDirectory(Path.Combine(root, "src", "App"));
        File.WriteAllText(Path.Combine(root, "src", "App", "A.cs"), files["src/App/A.cs"]);
        var ws = new CapturedWorkspace(root, ["src/App/A.cs"], files);
        var diagnostics = new List<Diagnostic>();
        var inputs = new SortedSet<string>(StringComparer.Ordinal);

        var loaded = NoExecutionLoader.Load(ws, new DeclarationIndex(), new Dictionary<string, Microsoft.CodeAnalysis.SyntaxTree>(), diagnostics, _ => { }, inputs);

        Assert.Contains("nuget:$(CoveragePackage).Core/$(CoverageVersion) unevaluated", inputs);
        Assert.False(loaded.Single().DependenciesMissing);
        Assert.Contains(diagnostics, d => d.Message.Contains("cannot evaluate"));
    }

    [Fact]
    public void The_heartbeat_keeps_beating_while_pool_workers_are_blocked_on_one_lock()
    {
        // FR9810. As AnalyzeAsync binds under memory pressure (#922): every pool worker waits on one lock while a holder works, so the pool is saturated.
        // A thread-pool timer at this period was measured silent for 2.3 to 2.8 s here (and 6.5 s over 90 s); its delay is bounded by thread
        // injection, so a bound loose enough for any load (10 s) would pass it too. 2 s is twenty periods for a thread that only sleeps.
        var period = TimeSpan.FromMilliseconds(100);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var gate = new object();
        TimeSpan last = TimeSpan.Zero, longest = TimeSpan.Zero;
        using var stop = new CancellationTokenSource();
        Heartbeat.Start(period, () => { lock (gate) { longest = longest > clock.Elapsed - last ? longest : clock.Elapsed - last; last = clock.Elapsed; } }, stop.Token);
        var one = new object();
        Parallel.For(0, 60, _ => { lock (one) { var end = clock.Elapsed + period; while (clock.Elapsed < end) { } } });
        stop.Cancel();
        lock (gate) Assert.True(longest < TimeSpan.FromSeconds(2), $"the heartbeat was silent for {longest.TotalSeconds:F1} s");
    }

    [Fact]
    public void A_heartbeat_that_cannot_write_ends_without_stopping_the_process()
    {
        // FR9810: a closed stdout makes the beat throw; on its own thread that would end the process.
        var beats = 0;
        using var stop = new CancellationTokenSource();
        Heartbeat.Start(TimeSpan.FromMilliseconds(20), () => { Interlocked.Increment(ref beats); throw new IOException("broken pipe"); }, stop.Token);
        Thread.Sleep(500);
        stop.Cancel();
        Assert.Equal(1, Volatile.Read(ref beats));
    }
}
