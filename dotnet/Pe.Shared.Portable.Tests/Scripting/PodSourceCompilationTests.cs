using Microsoft.CodeAnalysis;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Execution;
using System.Reflection;
using System.Text;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class PodSourceCompilationTests {
    [Test]
    public void Captured_helpers_bind_across_partial_types_aliases_global_usings_and_extensions() {
        var sources = Normalize("src/Census.cs",
            ("src/Census.cs", """
                using Size = Measurements.Reading<int>;
                public partial class Census : Report {
                    public int Count() => new Size(seed).Double() + Offset;
                }
                """),
            ("src/Census.Seed.cs", "public partial class Census { readonly int seed = Defaults.Start; }"),
            ("lib/Report.cs", "public abstract class Report { protected int Offset => 1; }"),
            ("lib/Defaults.cs", "global using Calculations; public static class Defaults { public static int Start => 21; }"),
            ("lib/Reading.cs", "namespace Measurements; public record Reading<T>(T Value);"),
            ("lib/Double.cs", """
                namespace Calculations;
                public static class Extensions {
                    public static int Double(this Measurements.Reading<int> reading) => reading.Value * 2;
                }
                """),
            ("pages/other/Broken.csx", "class Broken { void Invalid( }"),
            ("src/Other.cs", "MissingMethod();"));

        var compiled = Compile(sources);
        Assert.That(compiled.Success, Is.True, string.Join("\n", compiled.Diagnostics.Select(d => d.Message)));
        var census = Assembly.Load(compiled.AssemblyBytes!).GetType("Census", throwOnError: true)!;
        Assert.That(census.GetMethod("Count")!.Invoke(Activator.CreateInstance(census), null), Is.EqualTo(43));
    }

    // At the compiler boundary a standalone import works. Pod normalization currently drops type-free siblings.
    [Test]
    public void The_compiler_binds_a_standalone_global_using_file() {
        var compiled = Compile(new ScriptSourceSet([
            new("lib/Usings.cs", "global using System.Globalization;"),
            new("src/Census.cs", "public class Census { public CultureInfo Language => CultureInfo.CurrentCulture; }")
        ], "src/Census.cs"));
        Assert.That(compiled.Success, Is.True, string.Join("\n", compiled.Diagnostics.Select(d => d.Message)));
    }

    [Test]
    public void A_broken_dependency_reports_the_captured_helper_path() {
        var sources = Normalize("src/Census.cs",
            ("src/Census.cs", "public class Census { public int Count => Defaults.Start; }"),
            ("lib/Defaults.cs", "public static class Defaults { public static int Start => Missing; }"));

        var compiled = Compile(sources);
        Assert.That(compiled.Success, Is.False);
        Assert.That(compiled.Diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error &&
            d.Source == "lib/Defaults.cs"), Is.True);
    }

    [TestCase("src/First.cs", "East.Report")]
    [TestCase("src/Second.cs", "West.Report")]
    public void Only_the_selected_source_supplies_the_container(string path, string expected) {
        var sources = Normalize(path,
            ("src/First.cs", "namespace East; public class Report : PeScriptContainer { public override void Execute() {} }"),
            ("src/Second.cs", "namespace West; public class Report : PeScriptContainer { public override void Execute() {} }"));

        var resolver = new ScriptEntryPointResolver("PeScriptContainer");
        Assert.That(resolver.ResolveEntryPointContainerTypeNames(sources), Is.EqualTo(new[] { expected }));
    }

    private static ScriptCompilationResult Compile(ScriptSourceSet sources) => new ScriptCompilationService([])
        .Compile(sources, [MetadataReference.CreateFromFile(typeof(object).Assembly.Location)], []);

    private static ScriptSourceSet Normalize(string path, params (string Path, string Content)[] scripts) {
        static ScriptPodSourceFile Member(string name, string content) =>
            new(name, Convert.ToBase64String(Encoding.UTF8.GetBytes(content)));

        var bundle = new ScriptPodSourceBundle([
            Member("pod.json", """{"schemaVersion":2,"id":"counts","name":"Counts","version":"1.0.0"}"""),
            .. scripts.Select(script => Member(script.Path, script.Content))
        ]);
        return ScriptPodSourceNormalizer.Normalize(bundle, "counts", path).SourceSet;
    }
}
