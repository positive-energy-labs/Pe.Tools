using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Execution;
using System.Reflection;
using System.Runtime.Loader;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class ScriptAssemblyLoadServiceHostBindingTests {
    [Test]
    public void Competing_library_types_stay_ambiguous_and_the_conflict_is_reported_first() {
        var folder = CreateTempDir("pod-conflict-" + Guid.NewGuid().ToString("N"));
        try {
            var duplicate = Path.Combine(folder, "Bundled.dll");
            File.WriteAllBytes(duplicate, CompileLibrary("Bundled", "namespace Newtonsoft.Json; public static class JsonConvert { }"));
            string[] paths = [typeof(Newtonsoft.Json.JsonConvert).Assembly.Location, duplicate];
            var scope = new ScriptAssemblyLoadService().CreateScope(paths, paths, typeof(ScriptAssemblyLoadService).Assembly.Location, []);
            using var resolver = scope.ResolverScope;
            var script = new ScriptSourceFile("Conflict.cs", "class Check { void Test() { Missing(); var item = typeof(Newtonsoft.Json.JsonConvert); } }");
            var result = new ScriptCompilationService([]).Compile(new([script], script.Name), scope.MetadataReferences, []);
            Assert.That(result.Success, Is.False);
            var message = ScriptFailureText.Of(new(ScriptExecutionStatus.CompilationFailed, "", [.. result.Diagnostics], "", "", null, "proof"));
            Assert.That(message.Split('\n')[0], Does.Contain("CS0433").And.Contain("Newtonsoft.Json").And.Contain("Bundled"));
            Assert.That(message, Does.Contain("CS0103"));
            var fixedScope = new ScriptAssemblyLoadService().CreateScope([paths[0]], [paths[0]], typeof(ScriptAssemblyLoadService).Assembly.Location, []);
            using var fixedResolver = fixedScope.ResolverScope;
            var repaired = new ScriptCompilationService([]).Compile(new([script], script.Name), fixedScope.MetadataReferences, []);
            Assert.That(repaired.Diagnostics.Where(d => d.Severity == ScriptDiagnosticSeverity.Error).Select(d => d.Code), Is.EqualTo(new[] { "CS0103" }));
        } finally { TryDeleteDir(folder); }
    }

    [TestCase(false)]
    [TestCase(true)]
    public void Pod_library_shims_do_not_replace_framework_types(bool cached) {
        var folder = CreateTempDir("pod-shim-" + Guid.NewGuid().ToString("N"));
        var name = "Microsoft.Witness" + Guid.NewGuid().ToString("N");
        var path = Path.Combine(folder, name + ".dll");
        try {
            var library = CompileLibrary(name, """
                namespace System.Collections.Generic { public interface IReadOnlyList<T> { } }
                namespace PodLibrary { public static class Probe { public static long Value() => 42; } }
                """);
            File.WriteAllBytes(path, library);
            var loader = new ScriptAssemblyLoadService();
            var diagnostics = new List<ScriptDiagnostic>();
            var scope = loader.CreateScope([path], [path], typeof(ScriptAssemblyLoadService).Assembly.Location, diagnostics, cached);
            using var resolver = scope.ResolverScope;
            Assert.That(diagnostics, Is.Empty);
            const string script = """
                using System.Collections.Generic;
                public sealed record ElbowResult(IReadOnlyList<long> Created, IReadOnlyList<long> Modified);
                public static class Check {
                    public static long Run() {
                        var result = new ElbowResult(new List<long> { PodLibrary.Probe.Value() }, new long[0]);
                        return result.Created[0];
                    }
                }
                """;
            var compiler = new ScriptCompilationService([]);
            var result = compiler.Compile(new([new("Elbow.cs", script)], "Elbow.cs"), scope.MetadataReferences, [],
                baseCompilation: cached ? compiler.CreateBaseCompilation(scope.MetadataReferences, []) : null);
            Assert.That(result.Success, Is.True, ShippedPods.Diagnostics(result.Diagnostics));
            var assembly = resolver.LoadScriptAssembly(result.AssemblyBytes!);
            Assert.That(assembly.GetType("ElbowResult")!.GetProperty("Created")!.PropertyType, Is.EqualTo(typeof(IReadOnlyList<long>)));
            Assert.That(assembly.GetType("Check")!.GetMethod("Run")!.Invoke(null, null), Is.EqualTo(42L));
            Assert.That(File.ReadAllBytes(path), Is.EqualTo(library));
        } finally { TryDeleteDir(folder); }
    }

    [Test]
    public void DevLane_script_loading_unloaded_payload_sibling_does_not_poison_subsequent_host_bind_with_0x80131515() {
        var suffix = Guid.NewGuid().ToString("N")[..8];
        var depName = $"WitnessPeSpace_{suffix}";
        var hostName = $"WitnessHostSpace_{suffix}";
        var runtimeName = $"WitnessScriptRuntime_{suffix}";
        var payloadDir = CreateTempDir($"pe-alc-dev-{suffix}");

        Func<AssemblyLoadContext, AssemblyName, Assembly?> earlyDefaultResolver = (_, name) => {
            if (!string.Equals(name.Name, depName, StringComparison.OrdinalIgnoreCase))
                return null;
            return AppDomain.CurrentDomain.GetAssemblies()
                .FirstOrDefault(a => string.Equals(a.GetName().Name, depName, StringComparison.OrdinalIgnoreCase));
        };

        AssemblyLoadContext.Default.Resolving += earlyDefaultResolver;
        try {
            var depBytes = CompileLibrary(
                depName,
                $$"""
                [assembly: System.Reflection.AssemblyVersion("0.7.43.0")]
                namespace {{depName}};
                public sealed record SolidBox(double Size);
                public static class Probe {
                    public static string Inside() => "inside";
                    public static SolidBox Unit() => new(1.0);
                }
                """);
            var depPath = Path.Combine(payloadDir, $"{depName}.dll");
            File.WriteAllBytes(depPath, depBytes);

            var runtimeBytes = CompileLibrary(runtimeName, $"namespace {runtimeName}; public static class Marker {{}}");
            var runtimePath = Path.Combine(payloadDir, $"{runtimeName}.dll");
            File.WriteAllBytes(runtimePath, runtimeBytes);

            var hostBytes = CompileLibrary(
                hostName,
                $$"""
                using {{depName}};
                namespace {{hostName}};
                public static class NativeSpaceOp {
                    public static string Run() => Probe.Inside();
                    public static double ReadBox(object box) => ((SolidBox)box).Size;
                }
                """,
                MetadataReference.CreateFromImage(depBytes));
            var hostPath = Path.Combine(payloadDir, $"{hostName}.dll");
            File.WriteAllBytes(hostPath, hostBytes);

            var scriptBytes = CompileLibrary(
                $"WitnessScript_{suffix}",
                $$"""
                using {{depName}};
                namespace WitnessScript;
                public static class Runner {
                    public static string Run() => Probe.Inside();
                    public static object MakeBox() => Probe.Unit();
                }
                """,
                MetadataReference.CreateFromImage(depBytes));

            var hostAssembly = Assembly.LoadFrom(hostPath);
            Assert.That(AssemblyLoadContext.GetLoadContext(hostAssembly), Is.SameAs(AssemblyLoadContext.Default));
            Assert.That(IsLoaded(depName), Is.False, "Precondition: Pe.Space sibling is not yet loaded.");

            var diagnostics = new List<ScriptDiagnostic>();
            var loader = new ScriptAssemblyLoadService();
            object? scriptBox;
            using (var scope = loader.CreateScope([depPath], [depPath], runtimePath, diagnostics).ResolverScope) {
                var scriptAssembly = scope.LoadScriptAssembly(scriptBytes);
                var runner = scriptAssembly.GetType("WitnessScript.Runner", throwOnError: true)!;
                Assert.That(runner.GetMethod("Run")!.Invoke(null, null), Is.EqualTo("inside"));
                scriptBox = runner.GetMethod("MakeBox")!.Invoke(null, null);
            }

            var nativeOp = hostAssembly.GetType($"{hostName}.NativeSpaceOp", throwOnError: true)!;
            string hostResult;
            try {
                hostResult = (string)nativeOp.GetMethod("Run")!.Invoke(null, null)!;
            } catch (TargetInvocationException ex) when (ex.InnerException is not null) {
                throw ex.InnerException;
            }

            Assert.That(hostResult, Is.EqualTo("inside"));
            Assert.That(nativeOp.GetMethod("ReadBox")!.Invoke(null, [scriptBox!]), Is.EqualTo(1.0),
                "Script and host must share one Type identity for the payload sibling.");

            var loadedDepCopies = AppDomain.CurrentDomain.GetAssemblies()
                .Where(a => string.Equals(a.GetName().Name, depName, StringComparison.OrdinalIgnoreCase))
                .ToList();
            Assert.That(loadedDepCopies, Has.Count.EqualTo(1));
            Assert.That(AssemblyLoadContext.GetLoadContext(loadedDepCopies[0])?.IsCollectible, Is.False,
                "Host-shipped payload sibling must live in a non-collectible context.");
        } finally {
            AssemblyLoadContext.Default.Resolving -= earlyDefaultResolver;
            TryDeleteDir(payloadDir);
        }
    }

    [Test]
    public void InstalledLane_script_binds_payload_sibling_into_payload_load_context_preserving_type_identity() {
        var suffix = Guid.NewGuid().ToString("N")[..8];
        var depName = $"WitnessInstalledSpace_{suffix}";
        var hostName = $"WitnessInstalledHost_{suffix}";
        var runtimeName = $"WitnessInstalledRuntime_{suffix}";
        var payloadDir = CreateTempDir($"pe-alc-inst-{suffix}");

        try {
            var depBytes = CompileLibrary(
                depName,
                $$"""
                [assembly: System.Reflection.AssemblyVersion("0.7.43.0")]
                namespace {{depName}};
                public sealed record SolidBox(double Size);
                public static class Probe {
                    public static SolidBox Unit() => new(2.5);
                }
                """);
            var depPath = Path.Combine(payloadDir, $"{depName}.dll");
            File.WriteAllBytes(depPath, depBytes);

            var runtimePath = Path.Combine(payloadDir, $"{runtimeName}.dll");
            File.WriteAllBytes(runtimePath, CompileLibrary(runtimeName, $"namespace {runtimeName}; public static class Marker {{}}"));

            var hostBytes = CompileLibrary(
                hostName,
                $$"""
                using {{depName}};
                namespace {{hostName}};
                public static class NativeSpaceOp {
                    public static double ReadBox(object box) => ((SolidBox)box).Size;
                    public static SolidBox OwnBox() => Probe.Unit();
                }
                """,
                MetadataReference.CreateFromImage(depBytes));
            var hostPath = Path.Combine(payloadDir, $"{hostName}.dll");
            File.WriteAllBytes(hostPath, hostBytes);

            var scriptBytes = CompileLibrary(
                $"InstalledScript_{suffix}",
                $$"""
                using {{depName}};
                namespace InstalledScript;
                public static class Runner {
                    public static object MakeBox() => Probe.Unit();
                }
                """,
                MetadataReference.CreateFromImage(depBytes));

            var payloadContext = new SimPayloadLoadContext(payloadDir);
            var hostAssembly = payloadContext.LoadFromAssemblyPath(hostPath);
            Assert.That(IsLoaded(depName), Is.False, "Precondition: Pe.Space sibling is not yet loaded.");

            var loader = new ScriptAssemblyLoadService(payloadContext);
            object? scriptBox;
            using (var scope = loader.CreateScope([depPath], [depPath], runtimePath, []).ResolverScope) {
                var scriptAssembly = scope.LoadScriptAssembly(scriptBytes);
                scriptBox = scriptAssembly.GetType("InstalledScript.Runner", throwOnError: true)!
                    .GetMethod("MakeBox")!.Invoke(null, null);
            }

            var nativeOp = hostAssembly.GetType($"{hostName}.NativeSpaceOp", throwOnError: true)!;
            var hostBox = nativeOp.GetMethod("OwnBox")!.Invoke(null, null)!;
            Assert.That(nativeOp.GetMethod("ReadBox")!.Invoke(null, [scriptBox!]), Is.EqualTo(2.5),
                "Script and installed payload must share one Type identity for the payload sibling.");
            Assert.That(scriptBox!.GetType(), Is.SameAs(hostBox.GetType()));
            Assert.That(AssemblyLoadContext.GetLoadContext(scriptBox.GetType().Assembly), Is.SameAs(payloadContext),
                "Payload sibling must load into the installed PayloadLoadContext, not Default or collectible ScriptLoadContext.");
        } finally {
            TryDeleteDir(payloadDir);
        }
    }

    [Test]
    public void User_pod_assembly_outside_payload_directory_still_hot_reloads_without_locking_file() {
        var suffix = Guid.NewGuid().ToString("N")[..8];
        var podLibName = $"WitnessPodLib_{suffix}";
        var runtimeName = $"WitnessPodRuntime_{suffix}";
        var payloadDir = CreateTempDir($"pe-alc-payload-{suffix}");
        var podDir = CreateTempDir($"pe-alc-pod-{suffix}");

        try {
            var runtimePath = Path.Combine(payloadDir, $"{runtimeName}.dll");
            File.WriteAllBytes(runtimePath, CompileLibrary(runtimeName, $"namespace {runtimeName}; public static class Marker {{}}"));

            var podLibPath = Path.Combine(podDir, $"{podLibName}.dll");
            var v1Bytes = CompileLibrary(podLibName, $"namespace {podLibName}; public static class Calc {{ public static string Version() => \"v1\"; }}");
            File.WriteAllBytes(podLibPath, v1Bytes);

            var scriptV1Bytes = CompileLibrary(
                $"PodScriptV1_{suffix}",
                $"using {podLibName}; namespace PodScript; public static class Runner {{ public static string Run() => Calc.Version(); }}",
                MetadataReference.CreateFromImage(v1Bytes));

            var loader = new ScriptAssemblyLoadService();
            using (var scope = loader.CreateScope([podLibPath], [podLibPath], runtimePath, []).ResolverScope) {
                var asm = scope.LoadScriptAssembly(scriptV1Bytes);
                Assert.That(asm.GetType("PodScript.Runner")!.GetMethod("Run")!.Invoke(null, null), Is.EqualTo("v1"));
            }

            var v2Bytes = CompileLibrary(podLibName, $"namespace {podLibName}; public static class Calc {{ public static string Version() => \"v2\"; }}");
            File.WriteAllBytes(podLibPath, v2Bytes);

            var scriptV2Bytes = CompileLibrary(
                $"PodScriptV2_{suffix}",
                $"using {podLibName}; namespace PodScript; public static class Runner {{ public static string Run() => Calc.Version(); }}",
                MetadataReference.CreateFromImage(v2Bytes));

            using (var scope = loader.CreateScope([podLibPath], [podLibPath], runtimePath, []).ResolverScope) {
                var asm = scope.LoadScriptAssembly(scriptV2Bytes);
                Assert.That(asm.GetType("PodScript.Runner")!.GetMethod("Run")!.Invoke(null, null), Is.EqualTo("v2"));
            }

            Assert.That(
                AssemblyLoadContext.Default.Assemblies.Any(a => string.Equals(a.GetName().Name, podLibName, StringComparison.OrdinalIgnoreCase)),
                Is.False,
                "User pod assemblies must never be loaded into the host's default context.");
        } finally {
            TryDeleteDir(payloadDir);
            TryDeleteDir(podDir);
        }
    }

    [Test]
    public void User_override_of_unloaded_payload_sibling_hot_reloads_for_script_without_poisoning_host() {
        var suffix = Guid.NewGuid().ToString("N")[..8];
        var depName = $"WitnessOverrideSpace_{suffix}";
        var hostName = $"WitnessOverrideHost_{suffix}";
        var runtimeName = $"WitnessOverrideRuntime_{suffix}";
        var payloadDir = CreateTempDir($"pe-alc-ov-payload-{suffix}");
        var customDir = CreateTempDir($"pe-alc-ov-custom-{suffix}");

        Func<AssemblyLoadContext, AssemblyName, Assembly?> earlyDefaultResolver = (_, name) => {
            if (!string.Equals(name.Name, depName, StringComparison.OrdinalIgnoreCase))
                return null;
            return AppDomain.CurrentDomain.GetAssemblies()
                .FirstOrDefault(a => string.Equals(a.GetName().Name, depName, StringComparison.OrdinalIgnoreCase));
        };

        AssemblyLoadContext.Default.Resolving += earlyDefaultResolver;
        try {
            var runtimePath = Path.Combine(payloadDir, $"{runtimeName}.dll");
            File.WriteAllBytes(runtimePath, CompileLibrary(runtimeName, $"namespace {runtimeName}; public static class Marker {{}}"));

            var hostDepBytes = CompileLibrary(
                depName,
                $$"""
                [assembly: System.Reflection.AssemblyVersion("0.7.43.0")]
                namespace {{depName}};
                public static class Probe { public static string Tag() => "host-copy"; }
                """);
            File.WriteAllBytes(Path.Combine(payloadDir, $"{depName}.dll"), hostDepBytes);

            var customDepBytes = CompileLibrary(
                depName,
                $$"""
                [assembly: System.Reflection.AssemblyVersion("0.7.43.0")]
                namespace {{depName}};
                public static class Probe { public static string Tag() => "custom-override"; }
                """);
            var customDepPath = Path.Combine(customDir, $"{depName}.dll");
            File.WriteAllBytes(customDepPath, customDepBytes);

            var hostBytes = CompileLibrary(
                hostName,
                $"using {depName}; namespace {hostName}; public static class NativeOp {{ public static string Run() => Probe.Tag(); }}",
                MetadataReference.CreateFromImage(hostDepBytes));
            var hostPath = Path.Combine(payloadDir, $"{hostName}.dll");
            File.WriteAllBytes(hostPath, hostBytes);

            var scriptBytes = CompileLibrary(
                $"OverrideScript_{suffix}",
                $"using {depName}; namespace OverrideScript; public static class Runner {{ public static string Run() => Probe.Tag(); }}",
                MetadataReference.CreateFromImage(customDepBytes));

            var hostAssembly = Assembly.LoadFrom(hostPath);
            var loader = new ScriptAssemblyLoadService();
            using (var scope = loader.CreateScope([customDepPath], [customDepPath], runtimePath, []).ResolverScope) {
                var scriptAssembly = scope.LoadScriptAssembly(scriptBytes);
                Assert.That(
                    scriptAssembly.GetType("OverrideScript.Runner")!.GetMethod("Run")!.Invoke(null, null),
                    Is.EqualTo("custom-override"),
                    "Explicit user <Reference> override must hot-reload for the script.");
            }

            string hostResult;
            try {
                hostResult = (string)hostAssembly.GetType($"{hostName}.NativeOp")!.GetMethod("Run")!.Invoke(null, null)!;
            } catch (TargetInvocationException ex) when (ex.InnerException is not null) {
                throw ex.InnerException;
            }

            Assert.That(hostResult, Is.EqualTo("host-copy"),
                "Host must bind its own non-collectible payload copy even after a user override script ran first.");
        } finally {
            AssemblyLoadContext.Default.Resolving -= earlyDefaultResolver;
            TryDeleteDir(payloadDir);
            TryDeleteDir(customDir);
        }
    }

    private static bool IsLoaded(string simpleName) =>
        AppDomain.CurrentDomain.GetAssemblies()
            .Any(a => string.Equals(a.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase));

    private static byte[] CompileLibrary(string assemblyName, string source, params MetadataReference[] extraReferences) {
        var tpa = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Select(path => MetadataReference.CreateFromFile(path))
            .Cast<MetadataReference>()
            .Concat(extraReferences);
        var compilation = CSharpCompilation.Create(
            assemblyName,
            [CSharpSyntaxTree.ParseText(source)],
            tpa,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        using var stream = new MemoryStream();
        var emit = compilation.Emit(stream);
        Assert.That(emit.Success, Is.True, () => string.Join(Environment.NewLine, emit.Diagnostics));
        return stream.ToArray();
    }

    private static string CreateTempDir(string prefix) {
        var path = Path.Combine(Path.GetTempPath(), prefix);
        Directory.CreateDirectory(path);
        return path;
    }

    private static void TryDeleteDir(string path) {
        try {
            if (Directory.Exists(path))
                Directory.Delete(path, recursive: true);
        } catch {
        }
    }

    private sealed class SimPayloadLoadContext(string payloadDir)
        : AssemblyLoadContext($"pe-payload-sim:{Path.GetFileName(payloadDir)}", isCollectible: false) {
        protected override Assembly? Load(AssemblyName name) {
            var candidate = Path.Combine(payloadDir, name.Name + ".dll");
            return File.Exists(candidate) ? this.LoadFromAssemblyPath(candidate) : null;
        }
    }
}
