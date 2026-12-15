using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Scripting;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Runtime.Loader;

namespace Pe.Shared.Tests.Scripting;

/// <summary>
///     SCT-77: a script dependency that belongs to the host's bundle must bind through the context that
///     owns that bundle, at the moment the script first asks, never as a collectible per-run copy. Real
///     Roslyn-built assemblies stand in for the payload pair: A plays Pe.Revit.Space (its public API
///     returns B types, like CorridorHistory.Replay) and B plays Pe.Space. The host context mirrors the
///     SDK payload context: non-collectible, resolving names from its own directory.
/// </summary>
[TestFixture]
public sealed class ScriptBundleOwnerTests {
    private string _root = null!;

    [SetUp]
    public void SetUp() =>
        this._root = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "sct77-" + Guid.NewGuid().ToString("N"))).FullName;

    [Test]
    public void Cold_bundle_dependency_binds_through_the_host_bundle_context() {
        var pair = this.BuildPair();
        var host = new BundleLoadContext(pair.Bundle);
        _ = host.LoadFromAssemblyPath(pair.APath);
        Assert.That(LoadedNamed(pair.BName), Is.Empty, "cold: the host must not have loaded B before the script asks");

        var (value, bAssembly) = RunReplayScript([pair.APath, pair.BPath]);

        Assert.That(value, Is.EqualTo(1.5));
        Assert.That(AssemblyLoadContext.GetLoadContext(bAssembly), Is.SameAs(host));
        Assert.That(LoadedNamed(pair.BName).Single(), Is.SameAs(bAssembly), "exactly one B is loaded");
        AssertIsCandidate(bAssembly, pair.BPath);
    }

    [Test]
    public void Warm_bundle_dependency_reuses_the_host_copy() {
        var pair = this.BuildPair();
        var host = new BundleLoadContext(pair.Bundle);
        _ = host.LoadFromAssemblyPath(pair.APath);
        var hostB = host.LoadFromAssemblyName(new AssemblyName(pair.BName));

        var (value, bAssembly) = RunReplayScript([pair.APath, pair.BPath]);

        Assert.That(value, Is.EqualTo(1.5));
        Assert.That(bAssembly, Is.SameAs(hostB));
    }

    [TestCase(false, TestName = "Rebuilt_external_dependency_byte_loads_per_run_when_host_is_cold")]
    [TestCase(true, TestName = "Rebuilt_external_dependency_byte_loads_per_run_when_host_has_the_bundle_copy")]
    public void Rebuilt_external_dependency_stays_in_the_collectible_per_run_context(bool hostHasBundleB) {
        var pair = this.BuildPair();
        var host = new BundleLoadContext(pair.Bundle);
        _ = host.LoadFromAssemblyPath(pair.APath);
        if (hostHasBundleB)
            _ = host.LoadFromAssemblyName(new AssemblyName(pair.BName));
        var rebuiltB = Compile(Path.Combine(this._root, "dev"), pair.BName, LibBSource("dev"));

        var (build, bAssembly) = RunMarkerScript(rebuiltB, out var scriptContext);

        Assert.That(build, Is.EqualTo("dev"));
        Assert.That(AssemblyLoadContext.GetLoadContext(bAssembly), Is.SameAs(scriptContext));
        Assert.That(scriptContext.IsCollectible && scriptContext.Name!.StartsWith("PeScript-"), Is.True, scriptContext.Name);
        Assert.That(host.Assemblies.Where(a => a.GetName().Name == pair.BName).Select(a => a.Location),
            hostHasBundleB ? Is.EqualTo(new[] { pair.BPath }) : Is.Empty,
            "the external rebuild must never be placed in the host context");
    }

    [TestCase("bundle-decoy", TestName = "Decoy_in_sibling_directory_sharing_the_bundle_prefix_is_not_bound_through_the_owner")]
    [TestCase("bundle/sub", TestName = "Decoy_in_bundle_subdirectory_is_not_bound_through_the_owner")]
    public void Same_name_decoy_outside_the_bundle_directory_is_not_owned(string decoyDirectory) {
        var pair = this.BuildPair();
        var host = new BundleLoadContext(pair.Bundle);
        _ = host.LoadFromAssemblyPath(pair.APath);
        var decoyB = Compile(Path.Combine(this._root, decoyDirectory), pair.BName, LibBSource("decoy"));

        var (build, bAssembly) = RunMarkerScript(decoyB, out var scriptContext);

        Assert.That(build, Is.EqualTo("decoy"));
        Assert.That(AssemblyLoadContext.GetLoadContext(bAssembly), Is.SameAs(scriptContext));
        Assert.That(host.Assemblies.Any(a => a.GetName().Name == pair.BName), Is.False,
            "a name match outside the bundle directory must not reach the host context");
    }

    [Test]
    public void Owner_resolving_a_different_copy_fails_closed_instead_of_binding_it() {
        var pair = this.BuildPair();
        var elsewhereB = Compile(Path.Combine(this._root, "elsewhere"), pair.BName, LibBSource("elsewhere"));
        var host = new BundleLoadContext(pair.Bundle, new Dictionary<string, string> { [pair.BName] = elsewhereB });
        _ = host.LoadFromAssemblyPath(pair.APath);

        var failure = Assert.Catch(() => RunReplayScript([pair.APath, pair.BPath]))!;

        var chain = string.Join(" | ", Chain(failure).Select(e => $"{e.GetType().Name}: {e.Message}"));
        TestContext.WriteLine(chain);
        Assert.That(chain, Does.Contain(pair.BPath).And.Contain(elsewhereB), chain);
    }

    private static (double Value, Assembly B) RunReplayScript(IReadOnlyList<string> runtimeReferences) {
        var result = RunScript(runtimeReferences, """
            public static class Sct77Script {
                public static object[] Run() {
                    var history = LibA.History.Replay();
                    return new object[] { history.Points[0].X, typeof(LibB.Vec3).Assembly };
                }
            }
            """, out _);
        return ((double)result[0], (Assembly)result[1]);
    }

    private static (string Build, Assembly B) RunMarkerScript(string bPath, out AssemblyLoadContext scriptContext) {
        var result = RunScript([bPath], """
            public static class Sct77Script {
                public static object[] Run() => new object[] { LibB.Marker.Build, typeof(LibB.Marker).Assembly };
            }
            """, out scriptContext);
        return ((string)result[0], (Assembly)result[1]);
    }

    // The production path: CreateScope -> compile against its references -> LoadScriptAssembly -> run.
    private static object[] RunScript(IReadOnlyList<string> runtimeReferences, string source, out AssemblyLoadContext scriptContext) {
        var diagnostics = new List<ScriptDiagnostic>();
        var scope = new ScriptAssemblyLoadService().CreateScope(
            [], runtimeReferences, typeof(ScriptAssemblyLoadService).Assembly.Location /* = PeScriptContainer's assembly, as in production */, diagnostics);
        var compilation = CSharpCompilation.Create(
            "Sct77Script_" + Guid.NewGuid().ToString("N"),
            [CSharpSyntaxTree.ParseText(source)],
            scope.MetadataReferences,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        using var image = new MemoryStream();
        var emit = compilation.Emit(image);
        Assert.That(emit.Success, Is.True, string.Join("\n", emit.Diagnostics));

        var script = scope.ResolverScope.LoadScriptAssembly(image.ToArray());
        scriptContext = AssemblyLoadContext.GetLoadContext(script)!;
        try {
            return (object[])script.GetType("Sct77Script")!.GetMethod("Run")!.Invoke(null, null)!;
        } catch (TargetInvocationException ex) when (ex.InnerException != null) {
            TestContext.WriteLine($"script failed: {ex.InnerException.GetType().FullName} 0x{ex.InnerException.HResult:X8}: {ex.InnerException.Message}"
                                  + $" | inner: {ex.InnerException.InnerException?.GetType().Name}: {ex.InnerException.InnerException?.Message}");
            throw ex.InnerException;
        }
    }

    private Pair BuildPair() {
        var suffix = Guid.NewGuid().ToString("N")[..12];
        var (aName, bName) = ("Sct77A_" + suffix, "Sct77B_" + suffix);
        var bundle = Path.Combine(this._root, "bundle");
        var bPath = Compile(bundle, bName, LibBSource("bundle"));
        var aPath = Compile(bundle, aName, """
            namespace LibA {
                public sealed class Historical {
                    public Historical(LibB.Vec3[] points) => Points = points;
                    public LibB.Vec3[] Points { get; }
                }
                public static class History {
                    public static Historical Replay() => new Historical(new[] { new LibB.Vec3(1.5) });
                }
            }
            """, bPath);
        return new Pair(bundle, aPath, bPath, bName);
    }

    private static string LibBSource(string build) => $$"""
        namespace LibB {
            public sealed class Vec3 {
                public Vec3(double x) => X = x;
                public double X { get; }
            }
            public static class Marker { public static string Build => "{{build}}"; }
        }
        """;

    private static string Compile(string directory, string assemblyName, string source, params string[] references) {
        var frameworkReferences = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator)
            .Where(path => Path.GetFileName(path) is "System.Runtime.dll" or "System.Private.CoreLib.dll" or "netstandard.dll");
        var compilation = CSharpCompilation.Create(
            assemblyName,
            [CSharpSyntaxTree.ParseText(source)],
            frameworkReferences.Concat(references).Select(path => (MetadataReference)MetadataReference.CreateFromImage(File.ReadAllBytes(path))),
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        var path = Path.Combine(Directory.CreateDirectory(directory).FullName, assemblyName + ".dll");
        using (var file = File.Create(path)) {
            var emit = compilation.Emit(file);
            Assert.That(emit.Success, Is.True, string.Join("\n", emit.Diagnostics));
        }
        return path;
    }

    private static void AssertIsCandidate(Assembly loaded, string candidatePath) {
        Assert.That(Path.GetFullPath(loaded.Location), Is.EqualTo(Path.GetFullPath(candidatePath)));
        using var reader = new PEReader(File.OpenRead(candidatePath));
        var metadata = reader.GetMetadataReader();
        Assert.That(loaded.ManifestModule.ModuleVersionId, Is.EqualTo(metadata.GetGuid(metadata.GetModuleDefinition().Mvid)));
    }

    private static List<Assembly> LoadedNamed(string name) =>
        AppDomain.CurrentDomain.GetAssemblies().Where(a => a.GetName().Name == name).ToList();

    private static IEnumerable<Exception> Chain(Exception? exception) {
        for (; exception != null; exception = exception.InnerException)
            yield return exception;
    }

    private sealed record Pair(string Bundle, string APath, string BPath, string BName);

    // Mirrors the SDK payload context: non-collectible, resolves a name from its own directory. The
    // optional redirect makes it resolve one name to a file outside the bundle (the identity-mismatch case).
    private sealed class BundleLoadContext(string directory, IReadOnlyDictionary<string, string>? redirects = null)
        : AssemblyLoadContext("Sct77Host-" + Guid.NewGuid().ToString("N"), isCollectible: false) {
        protected override Assembly? Load(AssemblyName assemblyName) {
            var path = redirects != null && redirects.TryGetValue(assemblyName.Name!, out var redirect)
                ? redirect
                : Path.Combine(directory, assemblyName.Name + ".dll");
            return File.Exists(path) ? this.LoadFromAssemblyPath(path) : null;
        }
    }
}
