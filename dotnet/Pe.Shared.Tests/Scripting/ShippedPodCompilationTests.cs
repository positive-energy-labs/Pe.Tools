using Microsoft.CodeAnalysis;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.Context;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Execution;
using System.Reflection;
using System.Text;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ShippedPodCompilationTests {
    [TestCase("src/Census.cs", 21)]
    [TestCase("src/Check.cs", 22)]
    [TestCase("src/Nested.cs", 23)]
    [TestCase("pages/check/Run.csx", 42)]
    public void The_selected_container_runs_with_its_helpers_and_other_containers_present(string path, int expected) {
        static ScriptPodSourceFile Member(string name, string content) =>
            new(name, Convert.ToBase64String(Encoding.UTF8.GetBytes(content)));

        var bundle = new ScriptPodSourceBundle([
            Member("pod.json", """{"schemaVersion":2,"id":"counts","name":"Counts","version":"1.0.0"}"""),
            Member("lib/Usings.cs", "global using Tally = Counts.Counter;"),
            Member("lib/Tally.cs", "namespace Counts; public static class Counter { public static int Value; public const int Seed = 21; }"),
            Member("src/Other.cs", "public class Other : PeScriptContainer { public override void Execute() => Tally.Value = -1; }"),
            Member("src/Census.cs", """
                namespace Reports;
                public class Census : PeScriptContainer {
                    public override void Execute() => Tally.Value = Tally.Seed;
                }
                """),
            Member("src/Nested.cs", """
                namespace Reports;
                public class Outer {
                    public class Census : PeScriptContainer {
                        public override void Execute() => Tally.Value = Tally.Seed + 2;
                    }
                }
                """),
            Member("src/Check.cs", "Tally.Value = Tally.Seed + 1;"),
            Member("pages/check/Run.csx", "using Count = Counts.Counter; Tally.Value = 2 * Count.Seed;"),
            Member("pages/check/Broken.csx", "class Broken { void Invalid( }"),
            Member("src/Unselected.cs", "MissingMethod();")
        ]);
        var sources = ScriptPodSourceNormalizer.Normalize(bundle, path).SourceSet;
        var compiled = new ScriptCompilationService(ScriptFileTemplates.DefaultUsings).Compile(sources, MetadataReferences(), []);
        Assert.That(compiled.Success, Is.True, ShippedPods.Diagnostics(compiled.Diagnostics));

        var assembly = Assembly.Load(compiled.AssemblyBytes!);
        Assert.That(assembly.GetType("Other")?.IsSubclassOf(typeof(PeScriptContainer)), Is.True);
        var entry = new ScriptEntryPointResolver(nameof(PeScriptContainer))
            .ResolveEntryPointContainerTypeNames(sources).Single();
        var script = (PeScriptContainer)Activator.CreateInstance(assembly.GetType(entry, throwOnError: true)!)!;
        script.Execute();
        Assert.That(assembly.GetType("Counts.Counter")!.GetField("Value")!.GetValue(null), Is.EqualTo(expected));
    }

    [TestCaseSource(typeof(ShippedPods), nameof(ShippedPods.All))]
    public void Every_first_boot_shipped_pod_entrypoint_compiles(string pod) =>
        ShippedPods.AssertCompiles(pod, MetadataReferences());

    private static IReadOnlyList<MetadataReference> MetadataReferences() {
        var testDirectory = TestContext.CurrentContext.TestDirectory;
        var runtimePaths = new[] {
            Path.Combine(testDirectory, "Pe.Revit.Scripting.dll"),
            Path.Combine(testDirectory, "Pe.Shared.RevitData.dll"),
            Path.Combine(testDirectory, "revit-refs", "RevitAPI.dll"),
            Path.Combine(testDirectory, "revit-refs", "RevitAPIUI.dll")
        };
        return runtimePaths.Concat(Directory.GetFiles(testDirectory, "Pe.Revit*.dll")).Concat(AppDomain.CurrentDomain.GetAssemblies()
            .Where(assembly => !assembly.IsDynamic && !string.IsNullOrWhiteSpace(assembly.Location))
            .Select(assembly => assembly.Location))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Select(path => MetadataReference.CreateFromFile(path))
            .ToList();
    }
}
