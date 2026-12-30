using Microsoft.CodeAnalysis;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.Scripting.Execution;
using System.Diagnostics.CodeAnalysis;

namespace Pe.Shared.Portable.Tests.Run;

[TestFixture]
public sealed class CsMemberDispatcherTests {
    public sealed record SampleInput(string Name, int Count = 7);
    public sealed record SampleOutput(string Label, int Total, string? DocTitle);
    private sealed record FakeDocument(string Title, bool IsFamily);

    private sealed class FakeDocumentBinder : ICsDocumentBinder {
        public object? BindDocument(CsMemberDocumentKind kind, Type parameterType, object? rawDocument) {
            if (kind == CsMemberDocumentKind.None) return null;
            var doc = rawDocument as FakeDocument;
            CsMemberDocumentGate.Require(kind, doc is not null, doc?.IsFamily == true);
            return doc!;
        }
    }

    public static class SampleLibrary {
        public static SampleOutput Echo(SampleInput input) =>
            new(input.Name.ToUpperInvariant(), input.Count * 2, null);

        public static async Task<SampleOutput> EchoAsync(SampleInput input, CancellationToken ct) {
            await Task.Yield();
            ct.ThrowIfCancellationRequested();
            return new SampleOutput(input.Name, input.Count, null);
        }

        [Experimental("PE_ALPHA_SAMPLE")]
        public static int ExperimentalCalc(SampleInput input) => input.Count + 1;
    }

    [Test]
    public async Task Dispatches_registered_public_library_methods_without_Op_attribute() {
        var registry = new CsMemberRegistry();
        registry.RegisterMethod(typeof(SampleLibrary).GetMethod(nameof(SampleLibrary.Echo))!, memberId: "cs:Sample.Echo", pureRead: true);
        registry.RegisterMethod(typeof(SampleLibrary).GetMethod(nameof(SampleLibrary.EchoAsync))!, memberId: "cs:Sample.EchoAsync", pureRead: true);
        var dispatcher = new CsMemberDispatcher(registry);

        var syncResult = await dispatcher.InvokeAsync(
            "cs:Sample.Echo",
            JObject.Parse("""{"name":"duct"}"""),
            rawDocument: null,
            new FakeDocumentBinder()
        );
        Assert.That(syncResult, Is.EqualTo(new SampleOutput("DUCT", 14, null)));

        var asyncResult = await dispatcher.InvokeAsync(
            "cs:Sample.EchoAsync",
            JObject.Parse("""{"name":"pipe","count":3}"""),
            rawDocument: null,
            new FakeDocumentBinder()
        );
        Assert.That(asyncResult, Is.EqualTo(new SampleOutput("pipe", 3, null)));
    }

    [Test]
    public async Task Enforces_experimental_optIn_and_allows_when_opted_in() {
        var registry = new CsMemberRegistry();
        registry.RegisterMethod(
            typeof(SampleLibrary).GetMethod(nameof(SampleLibrary.ExperimentalCalc))!,
            memberId: "cs:Sample.ExperimentalCalc",
            pureRead: true
        );
        var dispatcher = new CsMemberDispatcher(registry);

        var denied = Assert.ThrowsAsync<BridgeOperationException>(async () =>
            await dispatcher.InvokeAsync("cs:Sample.ExperimentalCalc", JObject.Parse("""{"name":"a","count":5}"""), null, new FakeDocumentBinder()));
        Assert.That(denied!.Issues.First().Code, Is.EqualTo("EXPERIMENTAL_OPT_IN_REQUIRED"));

        var allowed = await dispatcher.InvokeAsync(
            "cs:Sample.ExperimentalCalc",
            JObject.Parse("""{"name":"a","count":5}"""),
            null,
            new FakeDocumentBinder(),
            optIn: ["PE_ALPHA_SAMPLE"]
        );
        Assert.That(allowed, Is.EqualTo(6));
    }

    [Test]
    public async Task Supports_explicit_typed_registration_and_rejects_unknown_or_duplicate_members() {
        var registry = new CsMemberRegistry();
        registry.Register<SampleInput, int>("cs:Ducts.Count", input => input.Count + 10);
        Assert.Throws<InvalidOperationException>(() =>
            registry.Register<SampleInput, int>("cs:Ducts.Count", input => input.Count));

        var dispatcher = new CsMemberDispatcher(registry);
        var result = await dispatcher.InvokeAsync("cs:Ducts.Count", JObject.Parse("""{"name":"x"}"""), null, new FakeDocumentBinder());
        Assert.That(result, Is.EqualTo(17));

        var missing = Assert.ThrowsAsync<BridgeOperationException>(async () =>
            await dispatcher.InvokeAsync("cs:Ducts.Missing", null, null, new FakeDocumentBinder()));
        Assert.That(missing!.Issues.First().Code, Is.EqualTo("MEMBER_NOT_FOUND"));
    }

    [Test]
    public void DocumentGate_validates_project_and_family_document_kinds() {
        Assert.DoesNotThrow(() => CsMemberDocumentGate.Require(CsMemberDocumentKind.None, false, false));
        Assert.DoesNotThrow(() => CsMemberDocumentGate.Require(CsMemberDocumentKind.Document, true, false));
        Assert.DoesNotThrow(() => CsMemberDocumentGate.Require(CsMemberDocumentKind.Document, true, true));
        Assert.DoesNotThrow(() => CsMemberDocumentGate.Require(CsMemberDocumentKind.ProjectDocument, true, false));
        Assert.DoesNotThrow(() => CsMemberDocumentGate.Require(CsMemberDocumentKind.FamilyDocument, true, true));

        var missingDoc = Assert.Throws<BridgeOperationException>(() =>
            CsMemberDocumentGate.Require(CsMemberDocumentKind.Document, false, false));
        Assert.That(missingDoc!.Issues.First().Code, Is.EqualTo("INVALID_DOCUMENT"));

        var wrongForProject = Assert.Throws<BridgeOperationException>(() =>
            CsMemberDocumentGate.Require(CsMemberDocumentKind.ProjectDocument, true, true));
        Assert.That(wrongForProject!.Issues.First().Code, Is.EqualTo("INVALID_DOCUMENT"));

        var wrongForFamily = Assert.Throws<BridgeOperationException>(() =>
            CsMemberDocumentGate.Require(CsMemberDocumentKind.FamilyDocument, true, false));
        Assert.That(wrongForFamily!.Issues.First().Code, Is.EqualTo("INVALID_DOCUMENT"));
    }

    [Test]
    public void Cancels_cleanly_when_cancellation_token_is_already_requested() {
        var registry = new CsMemberRegistry();
        registry.Register<int>("cs:Sample.Ping", () => 1);
        var dispatcher = new CsMemberDispatcher(registry);
        using var cts = new CancellationTokenSource();
        cts.Cancel();

        Assert.ThrowsAsync<OperationCanceledException>(async () =>
            await dispatcher.InvokeAsync("cs:Sample.Ping", null, null, new FakeDocumentBinder(), cancellationToken: cts.Token));
    }

    [Test]
    public void ScriptCompilationService_base_compilation_and_optIn_compiles_experimental_as_info() {
        var tpa = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Select(path => MetadataReference.CreateFromFile(path))
            .Cast<MetadataReference>()
            .ToList();
        var compiler = new ScriptCompilationService(["System", "System.Diagnostics.CodeAnalysis"]);
        var baseComp = compiler.CreateBaseCompilation(tpa, []);
        var source = new ScriptSourceSet([
            new ScriptSourceFile("ExpProbe.cs", """
                public static class ExpProbe {
                    [Experimental("PE_ALPHA_DEMO")]
                    public static int Secret() => 42;
                    public static int Call() => Secret();
                }
                """)
        ], "ExpProbe.cs");

        var denied = compiler.Compile(source, tpa, [], baseCompilation: baseComp);
        Assert.That(denied.Success, Is.False);
        Assert.That(denied.Diagnostics.Any(d => d.Code == "PE_ALPHA_DEMO"), Is.True);

        var allowed = compiler.Compile(source, tpa, [], baseCompilation: baseComp, optInDiagnosticIds: ["PE_ALPHA_DEMO"]);
        Assert.That(allowed.Success, Is.True);
        Assert.That(allowed.AssemblyBytes, Is.Not.Null);
    }
}
