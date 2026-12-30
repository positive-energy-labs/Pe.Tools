using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Pe.Shared.Product;
using System.Collections.Immutable;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class ExperimentalAttributeTests {
    private const string BetaDiagnosticId = "PE_BETA_ROOMS";
    private const string AlphaDiagnosticId = "PE_ALPHA_FANS";

    private const string LibraryFixtureSource = """
        using System.Diagnostics.CodeAnalysis;

        namespace Pe.Test.ExperimentalSurface;

        public static class SampleSurface {
            [Experimental("PE_BETA_ROOMS")]
            public static string CallBeta() => "beta";

            [Experimental("PE_ALPHA_FANS")]
            public static string CallAlpha() => "alpha";

            public static string CallStable() => "stable";
        }
        """;

    private const string BetaCallerSource = """
        public static class BetaCaller {
            public static string Run() => Pe.Test.ExperimentalSurface.SampleSurface.CallBeta();
        }
        """;

    private const string AlphaCallerSource = """
        public static class AlphaCaller {
            public static string Run() => Pe.Test.ExperimentalSurface.SampleSurface.CallAlpha();
        }
        """;

    private const string BothCallerSource = """
        public static class BothCaller {
            public static string Run() =>
                Pe.Test.ExperimentalSurface.SampleSurface.CallBeta() + ":" +
                Pe.Test.ExperimentalSurface.SampleSurface.CallAlpha();
        }
        """;

    private const string StableCallerSource = """
        public static class StableCaller {
            public static string Run() => Pe.Test.ExperimentalSurface.SampleSurface.CallStable();
        }
        """;

    [Test]
    public void Experimental_attribute_compiles_and_enforces_identically_on_net8() {
        var refs = GetNet8Refs();
        var parseOptions = new CSharpParseOptions(
            LanguageVersion.Latest,
            preprocessorSymbols: ["NET", "NET8_0", "NET8_0_OR_GREATER"]);
        VerifyExperimentalBehavior("net8.0", refs, parseOptions, expectPolyfillAttribute: false);
    }

    [Test]
    public void Experimental_attribute_compiles_and_enforces_identically_on_net48() {
        var refs = GetNet48Refs();
        var parseOptions = new CSharpParseOptions(
            LanguageVersion.Latest,
            preprocessorSymbols: ["NETFRAMEWORK", "NET48", "NET48_OR_GREATER"]);
        VerifyExperimentalBehavior("net48", refs, parseOptions, expectPolyfillAttribute: true);
    }

    [Test]
    public void StabilityDiagnostics_validates_and_formats_alpha_and_beta_ids() {
        Assert.That(StabilityDiagnostics.IsExperimentalDiagnosticId("PE_BETA_ROOMS"), Is.True);
        Assert.That(StabilityDiagnostics.IsExperimentalDiagnosticId("PE_ALPHA_FANS"), Is.True);
        Assert.That(StabilityDiagnostics.TryGetFlavor("PE_BETA_ROOMS"), Is.EqualTo("beta"));
        Assert.That(StabilityDiagnostics.TryGetFlavor("PE_ALPHA_FANS"), Is.EqualTo("alpha"));
        Assert.That(StabilityDiagnostics.TryGetFlavor("PE_GAMMA_X"), Is.Null);
        Assert.That(StabilityDiagnostics.TryGetFlavor("PE_BETA_"), Is.Null);
        Assert.That(StabilityDiagnostics.TryGetFlavor("PE_BETA_lower"), Is.Null);
        Assert.That(StabilityDiagnostics.TryGetFlavor(null), Is.Null);
        Assert.That(StabilityDiagnostics.FormatDiagnosticId("beta", "rooms"), Is.EqualTo("PE_BETA_ROOMS"));
        Assert.That(StabilityDiagnostics.FormatDiagnosticId("alpha", "fans_v2"), Is.EqualTo("PE_ALPHA_FANS_V2"));
        Assert.Throws<ArgumentOutOfRangeException>(() => StabilityDiagnostics.FormatDiagnosticId("stable", "space"));
        Assert.Throws<ArgumentException>(() => StabilityDiagnostics.FormatDiagnosticId("beta", "bad-area"));
    }

    private static void VerifyExperimentalBehavior(
        string tfm,
        IReadOnlyList<MetadataReference> baseRefs,
        CSharpParseOptions parseOptions,
        bool expectPolyfillAttribute
    ) {
        var polyfillPath = ResolveRepoFile("dotnet", "Pe.Shared.Product", "ExperimentalAttribute.cs");
        var polyfillTree = CSharpSyntaxTree.ParseText(File.ReadAllText(polyfillPath), parseOptions, polyfillPath);
        var libraryTree = CSharpSyntaxTree.ParseText(LibraryFixtureSource, parseOptions, "SampleSurface.cs");

        var libCompilation = CSharpCompilation.Create(
            $"Pe.Test.ExperimentalSurface.{tfm}",
            [polyfillTree, libraryTree],
            baseRefs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

        using var libStream = new MemoryStream();
        var libEmit = libCompilation.Emit(libStream);
        Assert.That(libEmit.Success, Is.True,
            $"{tfm}: library emit failed: {string.Join(" | ", libEmit.Diagnostics)}");

        var attrType = libCompilation.GetTypeByMetadataName("System.Diagnostics.CodeAnalysis.ExperimentalAttribute");
        Assert.That(attrType, Is.Not.Null, $"{tfm}: ExperimentalAttribute must resolve");
        if (expectPolyfillAttribute) {
            Assert.That(attrType!.ContainingAssembly.Name, Is.EqualTo(libCompilation.AssemblyName),
                $"{tfm}: expected polyfill ExperimentalAttribute compiled into library");
        } else {
            Assert.That(attrType!.ContainingAssembly.Name, Is.Not.EqualTo(libCompilation.AssemblyName),
                $"{tfm}: expected BCL ExperimentalAttribute on net8.0");
        }

        libStream.Position = 0;
        var callerRefs = baseRefs.Append(MetadataReference.CreateFromImage(libStream.ToArray())).ToList();

        var betaNoOptIn = CompileCaller($"{tfm}_BetaNoOptIn", BetaCallerSource, callerRefs, parseOptions, []);
        Assert.That(betaNoOptIn.Success, Is.False, $"{tfm}: beta call without opt-in must fail");
        Assert.That(betaNoOptIn.Diagnostics.Any(d => d.Id == BetaDiagnosticId && d.Severity == DiagnosticSeverity.Error), Is.True,
            $"{tfm}: expected error {BetaDiagnosticId}");

        var alphaNoOptIn = CompileCaller($"{tfm}_AlphaNoOptIn", AlphaCallerSource, callerRefs, parseOptions, []);
        Assert.That(alphaNoOptIn.Success, Is.False, $"{tfm}: alpha call without opt-in must fail");
        Assert.That(alphaNoOptIn.Diagnostics.Any(d => d.Id == AlphaDiagnosticId && d.Severity == DiagnosticSeverity.Error), Is.True,
            $"{tfm}: expected error {AlphaDiagnosticId}");

        var betaWrongOptIn = CompileCaller($"{tfm}_BetaWrongOptIn", BetaCallerSource, callerRefs, parseOptions, [AlphaDiagnosticId]);
        Assert.That(betaWrongOptIn.Success, Is.False, $"{tfm}: wrong opt-in must still fail");
        Assert.That(betaWrongOptIn.Diagnostics.Any(d => d.Id == BetaDiagnosticId && d.Severity == DiagnosticSeverity.Error), Is.True);

        var betaWithInfo = CompileCaller(
            $"{tfm}_BetaInfo",
            BetaCallerSource,
            callerRefs,
            parseOptions,
            [BetaDiagnosticId, AlphaDiagnosticId]);
        Assert.That(betaWithInfo.Success, Is.True,
            $"{tfm}: beta call with ReportDiagnostic.Info must emit: {string.Join(" | ", betaWithInfo.Diagnostics)}");
        Assert.That(betaWithInfo.Diagnostics.Any(d => d.Id == BetaDiagnosticId && d.Severity == DiagnosticSeverity.Info), Is.True,
            $"{tfm}: expected Info {BetaDiagnosticId}");
        Assert.That(betaWithInfo.Diagnostics.Any(d => d.Id == AlphaDiagnosticId), Is.False,
            $"{tfm}: unused {AlphaDiagnosticId} must not be reported");

        var bothWithInfo = CompileCaller(
            $"{tfm}_BothInfo",
            BothCallerSource,
            callerRefs,
            parseOptions,
            [BetaDiagnosticId, AlphaDiagnosticId]);
        Assert.That(bothWithInfo.Success, Is.True,
            $"{tfm}: beta+alpha call with ReportDiagnostic.Info must emit");
        Assert.That(bothWithInfo.Diagnostics.Any(d => d.Id == BetaDiagnosticId && d.Severity == DiagnosticSeverity.Info), Is.True);
        Assert.That(bothWithInfo.Diagnostics.Any(d => d.Id == AlphaDiagnosticId && d.Severity == DiagnosticSeverity.Info), Is.True);

        var stableWithInfo = CompileCaller(
            $"{tfm}_StableInfo",
            StableCallerSource,
            callerRefs,
            parseOptions,
            [BetaDiagnosticId, AlphaDiagnosticId]);
        Assert.That(stableWithInfo.Success, Is.True);
        Assert.That(stableWithInfo.Diagnostics.Any(d => d.Id == BetaDiagnosticId || d.Id == AlphaDiagnosticId), Is.False);
    }

    private static (bool Success, ImmutableArray<Diagnostic> Diagnostics) CompileCaller(
        string assemblyName,
        string source,
        IReadOnlyList<MetadataReference> refs,
        CSharpParseOptions parseOptions,
        IEnumerable<string> optInDiagnosticIds
    ) {
        var specificOptions = optInDiagnosticIds.Aggregate(
            ImmutableDictionary<string, ReportDiagnostic>.Empty,
            static (map, id) => map.SetItem(id, ReportDiagnostic.Info));

        var tree = CSharpSyntaxTree.ParseText(source, parseOptions, $"{assemblyName}.cs");
        var compilation = CSharpCompilation.Create(
            assemblyName,
            [tree],
            refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
                .WithSpecificDiagnosticOptions(specificOptions));

        using var ms = new MemoryStream();
        var emit = compilation.Emit(ms);
        return (emit.Success, emit.Diagnostics);
    }

    private static IReadOnlyList<MetadataReference> GetNet8Refs() =>
        ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Select(static p => (MetadataReference)MetadataReference.CreateFromFile(p))
            .ToList();

    private static IReadOnlyList<MetadataReference> GetNet48Refs() {
        var nugetRoot = Environment.GetEnvironmentVariable("NUGET_PACKAGES")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".nuget", "packages");
        var refPkgDir = Path.Combine(nugetRoot, "microsoft.netframework.referenceassemblies.net48");
        var net48Dir = Directory.Exists(refPkgDir)
            ? Directory.EnumerateDirectories(refPkgDir, "v4.8", SearchOption.AllDirectories).FirstOrDefault()
            : null;
        Assert.That(net48Dir, Is.Not.Null,
            $"Missing microsoft.netframework.referenceassemblies.net48 under {refPkgDir}");

        var refs = new List<MetadataReference>();
        foreach (var name in new[] { "mscorlib.dll", "System.dll", "System.Core.dll" }) {
            var path = Path.Combine(net48Dir!, name);
            if (File.Exists(path))
                refs.Add(MetadataReference.CreateFromFile(path));
        }

        var facades = Path.Combine(net48Dir!, "Facades");
        if (Directory.Exists(facades)) {
            foreach (var name in new[] { "netstandard.dll", "System.Runtime.dll" }) {
                var path = Path.Combine(facades, name);
                if (File.Exists(path))
                    refs.Add(MetadataReference.CreateFromFile(path));
            }
        }

        return refs;
    }

    private static string ResolveRepoFile(params string[] segments) {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Pe.Tools.slnx")))
            dir = dir.Parent;
        Assert.That(dir, Is.Not.Null, "Could not locate Pe.Tools.slnx");
        var path = Path.Combine([dir!.FullName, .. segments]);
        Assert.That(File.Exists(path), Is.True, $"Missing repo file: {path}");
        return path;
    }
}
