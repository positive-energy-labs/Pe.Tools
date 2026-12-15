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
///     Roslyn-built assemblies stand in for the payload: Runtime plays Pe.Revit.Scripting (the
///     runtimeAssemblyPath CreateScope receives), A plays Pe.Revit.Space (its public API returns B types,
///     like CorridorHistory.Replay) and B plays Pe.Space, all flat in one bundle folder as in
///     payload\Pe.App\. Two host shapes, as the SDK has: <see cref="HostKind.Custom"/> mirrors the installed
///     lane's PayloadLoadContext (non-collectible, resolves names from its folder); <see cref="HostKind.Default"/>
///     mirrors the session lane's PayloadHost.LoadDev (Assembly.LoadFrom into the default context).
///     Isolation: the default context is process-global, so every case uses fresh temp folders and
///     assembly names unique per case; no case can see another case's assemblies by name or path.
/// </summary>
[TestFixture]
public sealed class ScriptBundleOwnerTests {
    public enum HostKind { Custom, Default }

    private string _root = null!;

    [SetUp]
    public void SetUp() =>
        this._root = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "sct77-" + Guid.NewGuid().ToString("N"))).FullName;

    [TestCase(HostKind.Custom, TestName = "Cold_bundle_dependency_binds_through_the_host_bundle_context")]
    [TestCase(HostKind.Default, TestName = "Cold_bundle_dependency_binds_through_the_default_context_when_the_host_is_LoadFrom")]
    public void Cold_bundle_dependency_binds_through_the_owner(HostKind kind) {
        var pair = this.BuildPair();
        var host = StartHost(pair, kind);
        Assert.That(LoadedNamed(pair.BName), Is.Empty, "cold: the host must not have loaded B before the script asks");

        var (value, bAssembly) = RunReplayScript(pair);

        Assert.That(value, Is.EqualTo(1.5));
        Assert.That(AssemblyLoadContext.GetLoadContext(bAssembly), Is.SameAs(host));
        Assert.That(LoadedNamed(pair.BName).Single(), Is.SameAs(bAssembly), "exactly one B is loaded");
        AssertIsCandidate(bAssembly, pair.BPath);
    }

    [TestCase(HostKind.Custom, TestName = "Warm_bundle_dependency_reuses_the_host_copy")]
    [TestCase(HostKind.Default, TestName = "Warm_bundle_dependency_reuses_the_default_context_copy")]
    public void Warm_bundle_dependency_reuses_the_host_copy(HostKind kind) {
        var pair = this.BuildPair();
        var host = StartHost(pair, kind);
        var hostB = kind == HostKind.Default
            ? Assembly.LoadFrom(pair.BPath)
            : host.LoadFromAssemblyName(new AssemblyName(pair.BName));

        var (value, bAssembly) = RunReplayScript(pair);

        Assert.That(value, Is.EqualTo(1.5));
        Assert.That(bAssembly, Is.SameAs(hostB));
    }

    [TestCase(false, TestName = "Rebuilt_external_dependency_byte_loads_per_run_when_host_is_cold")]
    [TestCase(true, TestName = "Rebuilt_external_dependency_byte_loads_per_run_when_host_has_the_bundle_copy")]
    public void Rebuilt_external_dependency_stays_in_the_collectible_per_run_context(bool hostHasBundleB) {
        var pair = this.BuildPair();
        var host = StartHost(pair, HostKind.Custom);
        if (hostHasBundleB)
            _ = host.LoadFromAssemblyName(new AssemblyName(pair.BName));
        var rebuiltB = Compile(Path.Combine(this._root, "dev"), pair.BName, LibBSource("dev"));

        var (build, bAssembly) = RunMarkerScript(pair, rebuiltB, out var scriptContext);

        Assert.That(build, Is.EqualTo("dev"));
        AssertPerRun(bAssembly, scriptContext);
        Assert.That(host.Assemblies.Where(a => a.GetName().Name == pair.BName).Select(a => a.Location),
            hostHasBundleB ? Is.EqualTo(new[] { pair.BPath }) : Is.Empty,
            "the external rebuild must never be placed in the host context");
    }

    // An external rebuild's folder may hold unrelated loaded non-collectible dlls; a loaded neighbour
    // proves nothing about ownership and must not promote the rebuild into a permanent context.
    [TestCase(HostKind.Custom, TestName = "Rebuilt_external_dependency_beside_a_loaded_custom_context_neighbour_is_not_promoted")]
    [TestCase(HostKind.Default, TestName = "Rebuilt_external_dependency_beside_a_loaded_default_context_neighbour_is_not_promoted")]
    public void Loaded_neighbour_does_not_make_an_external_folder_a_bundle(HostKind neighbourKind) {
        var pair = this.BuildPair();
        _ = StartHost(pair, neighbourKind);
        var dev = Path.Combine(this._root, "dev");
        var rebuiltB = Compile(dev, pair.BName, LibBSource("dev"));
        var neighbour = Compile(dev, "Sct77N_" + Guid.NewGuid().ToString("N")[..12], "namespace Neighbour { public static class N { } }");
        var neighbourAssembly = neighbourKind == HostKind.Default
            ? Assembly.LoadFrom(neighbour)
            : new BundleLoadContext(dev).LoadFromAssemblyPath(neighbour);
        Assert.That(AssemblyLoadContext.GetLoadContext(neighbourAssembly)!.IsCollectible, Is.False);

        var (build, bAssembly) = RunMarkerScript(pair, rebuiltB, out var scriptContext);

        Assert.That(build, Is.EqualTo("dev"));
        AssertPerRun(bAssembly, scriptContext);
        Assert.That(LoadedNamed(pair.BName).Where(a => !AssemblyLoadContext.GetLoadContext(a)!.IsCollectible), Is.Empty,
            "the external rebuild must not reach any permanent context");
    }

    [TestCase("bundle-decoy", TestName = "Decoy_in_sibling_directory_sharing_the_bundle_prefix_is_not_bound_through_the_owner")]
    [TestCase("bundle/sub", TestName = "Decoy_in_bundle_subdirectory_is_not_bound_through_the_owner")]
    public void Same_name_decoy_outside_the_bundle_directory_is_not_owned(string decoyDirectory) {
        var pair = this.BuildPair();
        var host = StartHost(pair, HostKind.Custom);
        var decoyB = Compile(Path.Combine(this._root, decoyDirectory), pair.BName, LibBSource("decoy"));

        var (build, bAssembly) = RunMarkerScript(pair, decoyB, out var scriptContext);

        Assert.That(build, Is.EqualTo("decoy"));
        AssertPerRun(bAssembly, scriptContext);
        Assert.That(host.Assemblies.Any(a => a.GetName().Name == pair.BName), Is.False,
            "a name match outside the bundle directory must not reach the host context");
    }

    [Test]
    public void Owner_resolving_a_different_copy_fails_closed_instead_of_binding_it() {
        var pair = this.BuildPair();
        var elsewhereB = Compile(Path.Combine(this._root, "elsewhere"), pair.BName, LibBSource("elsewhere"));
        _ = StartHost(pair, HostKind.Custom, new Dictionary<string, string> { [pair.BName] = elsewhereB });

        var failure = Assert.Catch(() => RunReplayScript(pair))!;

        var chain = string.Join(" | ", Chain(failure).Select(e => $"{e.GetType().Name}: {e.Message}"));
        TestContext.WriteLine(chain);
        Assert.That(chain, Does.Contain(pair.BPath).And.Contain(elsewhereB), chain);
    }

    // A Resolving handler on the owner that faults for an UNRELATED assembly while the requested one is
    // unresolved must propagate out of the script run: it is not "the owner cannot find it", so neither
    // the default-context LoadFrom nor the per-run byte-load may run. The custom host redirects B to a
    // missing file so its Load returns null and its Resolving event fires; Default fires it (B is not in
    // the TPA). The handler only answers this case's unique B and is removed in finally.
    [TestCase(HostKind.Custom, TestName = "Owner_handler_fault_for_another_assembly_propagates_from_a_custom_owner")]
    [TestCase(HostKind.Default, TestName = "Owner_handler_fault_for_another_assembly_propagates_from_the_default_owner")]
    public void Owner_handler_fault_for_another_assembly_propagates(HostKind kind) {
        var pair = this.BuildPair();
        var host = StartHost(pair, kind, kind == HostKind.Custom
            ? new Dictionary<string, string> { [pair.BName] = Path.Combine(this._root, "missing", pair.BName + ".dll") }
            : null);
        var unrelated = "Sct77Unrelated_" + Guid.NewGuid().ToString("N")[..12];
        Func<AssemblyLoadContext, AssemblyName, Assembly?> handler = (_, name) => name.Name == pair.BName
            ? throw new FileNotFoundException("SCT-77 test: handler fault for another assembly", unrelated)
            : null;
        host.Resolving += handler;
        try {
            var failure = Assert.Catch(() => RunReplayScript(pair))!;

            var chain = string.Join(" | ", Chain(failure).Select(e => $"{e.GetType().Name}({(e as FileNotFoundException)?.FileName}): {e.Message}"));
            TestContext.WriteLine(chain);
            Assert.That(chain, Does.Contain(unrelated), chain);
            Assert.That(LoadedNamed(pair.BName), Is.Empty, "no fallback copy (LoadFrom or byte-load) may be bound");
        } finally {
            host.Resolving -= handler;
        }
    }

    // Loads the runtime stand-in and A into the host, B stays unloaded (cold).
    private static AssemblyLoadContext StartHost(Pair pair, HostKind kind, IReadOnlyDictionary<string, string>? redirects = null) {
        if (kind == HostKind.Default) {
            _ = Assembly.LoadFrom(pair.RuntimePath);
            _ = Assembly.LoadFrom(pair.APath);
            return AssemblyLoadContext.Default;
        }
        var host = new BundleLoadContext(pair.Bundle, redirects);
        _ = host.LoadFromAssemblyPath(pair.RuntimePath);
        _ = host.LoadFromAssemblyPath(pair.APath);
        return host;
    }

    private static (double Value, Assembly B) RunReplayScript(Pair pair) {
        var result = RunScript(pair.RuntimePath, [pair.APath, pair.BPath], """
            public static class Sct77Script {
                public static object[] Run() {
                    var history = LibA.History.Replay();
                    return new object[] { history.Points[0].X, typeof(LibB.Vec3).Assembly };
                }
            }
            """, out _);
        return ((double)result[0], (Assembly)result[1]);
    }

    private static (string Build, Assembly B) RunMarkerScript(Pair pair, string bPath, out AssemblyLoadContext scriptContext) {
        var result = RunScript(pair.RuntimePath, [bPath], """
            public static class Sct77Script {
                public static object[] Run() => new object[] { LibB.Marker.Build, typeof(LibB.Marker).Assembly };
            }
            """, out scriptContext);
        return ((string)result[0], (Assembly)result[1]);
    }

    // The production path: CreateScope -> compile against its references -> LoadScriptAssembly -> run.
    // runtimeAssemblyPath is the bundle's runtime stand-in, as production passes the loaded Pe.Revit.Scripting.
    private static object[] RunScript(string runtimeAssemblyPath, IReadOnlyList<string> runtimeReferences, string source, out AssemblyLoadContext scriptContext) {
        var diagnostics = new List<ScriptDiagnostic>();
        var scope = new ScriptAssemblyLoadService().CreateScope([], runtimeReferences, runtimeAssemblyPath, diagnostics);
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
        var (runtimeName, aName, bName) = ("Sct77Runtime_" + suffix, "Sct77A_" + suffix, "Sct77B_" + suffix);
        var bundle = Path.Combine(this._root, "bundle");
        var runtimePath = Compile(bundle, runtimeName, "namespace Sct77Runtime { public static class Runtime { } }");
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
        return new Pair(bundle, runtimePath, aPath, bPath, bName);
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

    private static void AssertPerRun(Assembly loaded, AssemblyLoadContext scriptContext) {
        Assert.That(AssemblyLoadContext.GetLoadContext(loaded), Is.SameAs(scriptContext));
        Assert.That(scriptContext.IsCollectible && scriptContext.Name!.StartsWith("PeScript-"), Is.True, scriptContext.Name);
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

    private sealed record Pair(string Bundle, string RuntimePath, string APath, string BPath, string BName);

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
