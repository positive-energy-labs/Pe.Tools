using Microsoft.CodeAnalysis;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Execution;

internal static class ShippedPods {
    private static readonly HashSet<string> Debris = new(StringComparer.OrdinalIgnoreCase) {
        ".state", "output", "bin", "obj", "node_modules", ".git", ".vs", ".idea", ".cache", "cache", "dist", ".artifacts", "__pycache__"
    };

    private static string Folder(string pod) => Path.Combine(PrivateFixtures.RepoRoot(), "examples", "pods", pod);

    private static JObject Manifest(string pod) => JObject.Parse(File.ReadAllText(Path.Combine(Folder(pod), "pod.json")));

    public static IReadOnlyList<string> All() {
        var pods = Directory.GetDirectories(Folder("")).Where(folder => File.Exists(Path.Combine(folder, "pod.json")))
            .Select(folder => Path.GetFileName(folder)).OrderBy(name => name, StringComparer.Ordinal).ToList();
        return pods.Count > 0 ? pods : throw new InvalidOperationException($"No shipped Pod is under {Folder("")}.");
    }

    public static string Id(string pod) => Manifest(pod).Value<string>("id")!;

    public static IReadOnlyList<string> Entrypoints(string pod) =>
        (Manifest(pod)["entrypoints"] ?? new JArray())
            .Select(entry => entry.Value<string>("sourcePath")!)
            .Where(path => !path.EndsWith(".ts", StringComparison.Ordinal))
            .ToList();

    public static ScriptPodSourceBundle Capture(string pod) => new(
        new[] { "pod.json", "PeScripts.csproj" }.Select(name => Path.Combine(Folder(pod), name)).Where(File.Exists)
            .Concat(Scripts(Folder(pod)))
            .OrderBy(path => path, StringComparer.Ordinal)
            .Select(path => new ScriptPodSourceFile(
                Path.GetRelativePath(Folder(pod), path).Replace(Path.DirectorySeparatorChar, '/'),
                Convert.ToBase64String(File.ReadAllBytes(path))))
            .ToList());

    public static void AssertCompiles(string pod, IReadOnlyList<MetadataReference> references) => Assert.Multiple(() => {
        var compiler = new ScriptCompilationService(ScriptFileTemplates.DefaultUsings);
        foreach (var entrypoint in Entrypoints(pod)) {
            ScriptSourceSet sources;
            try {
                sources = ScriptPodSourceNormalizer.Normalize(Capture(pod), entrypoint).SourceSet;
            } catch (ArgumentException refusal) {
                Assert.Fail($"{pod}/{entrypoint}: {refusal.Message}");
                continue;
            }
            Assert.That(new ScriptEntryPointResolver("PeScriptContainer").ResolveEntryPointContainerTypeNames(sources),
                Has.Count.EqualTo(1), $"{pod}/{entrypoint}");
            var result = compiler.Compile(sources, references, []);
            Assert.That(result.Success, Is.True, $"{pod}/{entrypoint}: {Diagnostics(result.Diagnostics)}");
        }
    });

    public static string Diagnostics(IEnumerable<ScriptDiagnostic> diagnostics) =>
        string.Join("; ", diagnostics.Where(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error)
            .Select(diagnostic => $"{diagnostic.Source}: {diagnostic.Message}"));

    private static IEnumerable<string> Scripts(string directory) => Directory.EnumerateFiles(directory)
        .Where(ScriptingSourcePath.IsScript)
        .Concat(Directory.EnumerateDirectories(directory)
            .Where(child => !Debris.Contains(Path.GetFileName(child))).SelectMany(Scripts));
}
