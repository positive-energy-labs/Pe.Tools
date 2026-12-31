using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData.Serialization;
using Pe.Shared.Scripting.Execution;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class ScriptAnalysisTests {
    private static readonly ScriptCompilationService Compiler = new(ScriptFileTemplates.DefaultUsings);
    private static readonly Lazy<CSharpCompilation> Warm = new(() => Compiler.CreateBaseCompilation(StatementScriptTests.RevitReferences, []));

    private static IEnumerable<TestCaseData> Transactions() {
        yield return new TestCaseData("""public Action Run(Document doc) { using var tx = new Transaction(doc); return tx.Dispose; }""", "PE_TX_ESCAPE").SetName("delegate_to_transaction_method");
        yield return new TestCaseData("""public void Run(Document doc) { Transaction copy; using (var tx = new Transaction(doc)) { copy = tx; } copy.Start(); }""", "PE_TX_ESCAPE").SetName("outer_local_outlives_using_scope");
        yield return new TestCaseData("""public void Run(Document doc) { Transaction tx = null; try { tx = new(doc); tx = new(doc); } finally { tx?.Dispose(); } }""", "PE_TX_DISPOSAL").SetName("overwritten_before_disposal");
        yield return new TestCaseData("""public void Run(Document doc) { var tx = new Transaction(doc, "x"); tx.Start(); tx.Commit(); }""", "PE_TX_DISPOSAL").SetName("bare_new_transaction_without_using");
        yield return new TestCaseData("""public void Run(Document doc) { Transaction tx = new(doc, "x"); tx.Start(); tx.Commit(); }""", "PE_TX_DISPOSAL").SetName("bare_implicit_new_transaction_without_using");
        yield return new TestCaseData("""public void Run(Document doc) { var st = new SubTransaction(doc); st.Start(); st.Commit(); }""", "PE_TX_DISPOSAL").SetName("bare_subtransaction_without_using");
        yield return new TestCaseData("""public void Run(Document doc) { var tg = new TransactionGroup(doc, "g"); tg.Start(); tg.Assimilate(); }""", "PE_TX_DISPOSAL").SetName("bare_transaction_group_without_using");
        yield return new TestCaseData("""public void Run(Document doc) { var tx = new Transaction(doc, "x"); tx.Start(); tx.Commit(); tx.Dispose(); }""", "PE_TX_DISPOSAL").SetName("straight_line_dispose_without_try_finally");
        yield return new TestCaseData("""public void Run(Document doc) { var tx = new Transaction(doc, "x"); tx.Start(); try { tx.Commit(); } finally { tx.Dispose(); } }""", "PE_TX_DISPOSAL").SetName("statement_between_ctor_and_try_finally");
        yield return new TestCaseData("""public void Run(Document doc) { var tx = new Transaction(doc, "x"); try { tx.Start(); } finally { _ = doc.Title; } }""", "PE_TX_DISPOSAL").SetName("try_finally_missing_dispose");
        yield return new TestCaseData("""public void Run(Document doc, bool shouldDispose) { var tx = new Transaction(doc, "x"); try { tx.Start(); } finally { if (shouldDispose) tx.Dispose(); } }""", "PE_TX_DISPOSAL").SetName("try_finally_conditional_dispose");
        yield return new TestCaseData("""private Transaction? _tx; public void Run(Document doc) { this._tx = new Transaction(doc, "x"); }""", "PE_TX_ESCAPE").SetName("field_initializer_transaction");
        yield return new TestCaseData("""private readonly Transaction _tx; public ScriptHost(Document doc) { this._tx = new Transaction(doc, "x"); }""", "PE_TX_ESCAPE").SetName("field_direct_initializer_in_ctor");
        yield return new TestCaseData("""private Transaction? _saved; public void Run(Document doc) { using var tx = new Transaction(doc, "x"); this._saved = tx; }""", "PE_TX_ESCAPE").SetName("field_assignment_from_using_var");
        yield return new TestCaseData("""public Action Run(Document doc) { using var tx = new Transaction(doc, "x"); return () => tx.Commit(); }""", "PE_TX_ESCAPE").SetName("closure_capture_lambda_from_using_var");
        yield return new TestCaseData("""public Action Run(Document doc) { using var tx = new Transaction(doc, "x"); return delegate { tx.RollBack(); }; }""", "PE_TX_ESCAPE").SetName("closure_capture_anonymous_delegate");
        yield return new TestCaseData("""public void Run(Document doc) { Transaction Make() => new Transaction(doc, "x"); _ = Make(); }""", "PE_TX_ESCAPE").SetName("return_from_local_helper_arrow");
        yield return new TestCaseData("""public void Run(Document doc) { Transaction Make() { using var tx = new Transaction(doc, "x"); return tx; } _ = Make(); }""", "PE_TX_ESCAPE").SetName("return_from_local_helper_using_var");
        yield return new TestCaseData("""public Transaction Make(Document doc) { var tx = new Transaction(doc, "x"); return tx; }""", "PE_TX_DISPOSAL").SetName("return_from_method_bare");
        yield return new TestCaseData("""public void Run(Document doc) { var list = new List<Transaction>(); using var tx = new Transaction(doc, "x"); list.Add(tx); }""", "PE_TX_ESCAPE").SetName("collection_add_escape");
        yield return new TestCaseData("""private Transaction? _saved; public void Run(Document doc) { using var tx = new Transaction(doc, "x"); var alias = tx; this._saved = alias; }""", "PE_TX_ESCAPE").SetName("local_alias_then_field_escape");
        yield return new TestCaseData("""public void Run(Document doc) { _ = new Transaction(doc, "x"); }""", "PE_TX_DISPOSAL").SetName("bare_discarded_new_transaction");
        yield return new TestCaseData("""public void Run(Document doc) => Helper(doc); private static void Helper(Document doc) { var tx = new Transaction(doc, "helper"); tx.Start(); }""", "PE_TX_DISPOSAL").SetName("unmanaged_new_inside_helper_method");
        yield return new TestCaseData("""public void Run(Document doc) { using var tx = new Transaction(doc, "x"); tx.Start(); tx.Commit(); }""", null).SetName("using_var_transaction");
        yield return new TestCaseData("""public void Run(Document doc) { using Transaction tx = new(doc, "x"); tx.Start(); tx.Commit(); }""", null).SetName("using_var_implicit_new");
        yield return new TestCaseData("""public void Run(Document doc) { using (var tx = new Transaction(doc, "x")) { tx.Start(); tx.Commit(); } }""", null).SetName("using_block_transaction");
        yield return new TestCaseData("""public void Run(Document doc) { using (new Transaction(doc, "x")) { _ = doc.Title; } }""", null).SetName("using_expression_transaction");
        yield return new TestCaseData("""public void Run(Document doc) { using var st = new SubTransaction(doc); st.Start(); st.Commit(); }""", null).SetName("using_var_subtransaction");
        yield return new TestCaseData("""public void Run(Document doc) { using var g = new TransactionGroup(doc, "g"); g.Start(); g.Assimilate(); }""", null).SetName("using_var_transaction_group");
        yield return new TestCaseData("""public void Run(Document doc) { using (var g = new TransactionGroup(doc, "g")) { g.Start(); using (var tx = new Transaction(doc, "x")) { tx.Start(); tx.Commit(); } g.Assimilate(); } }""", null).SetName("nested_group_and_transaction_using");
        yield return new TestCaseData("""public void Run(Document doc) { var tx = new Transaction(doc, "x"); try { tx.Start(); tx.Commit(); } finally { tx.Dispose(); } }""", null).SetName("try_finally_direct_dispose");
        yield return new TestCaseData("""public void Run(Document doc) { Transaction? tx = null; try { tx = new Transaction(doc, "x"); tx.Start(); tx.Commit(); } finally { tx?.Dispose(); } }""", null).SetName("try_finally_nullable_conditional_dispose");
        yield return new TestCaseData("""public void Run(Document doc) { Transaction? tx = null; try { tx = new Transaction(doc, "x"); tx.Start(); tx.Commit(); } finally { if (tx is not null) tx.Dispose(); } }""", null).SetName("try_finally_null_guarded_dispose");
        yield return new TestCaseData("""private static void Transact(string name, Action edit) => edit(); public void Run(Document doc) { Transact("x", () => { _ = doc.Title; }); }""", null).SetName("transact_helper");
        yield return new TestCaseData("""private static void Transact(string name, Action edit) => edit(); private static void TransactGroup(string name, Action work) => work(); public void Run(Document doc) { TransactGroup("g", () => { Transact("x", () => { _ = doc.Title; }); }); }""", null).SetName("transact_group_helper");
        yield return new TestCaseData("""public void Run(Document doc) { using var tx = new Transaction(doc, "x"); tx.Start(); Func<int, int> sq = n => n * n; _ = sq(4); tx.Commit(); }""", null).SetName("using_var_with_unrelated_lambda");
    }

    [TestCaseSource(nameof(Transactions))]
    public void Checks_transaction_lifetime(string body, string? code) {
        var result = Compile($"public sealed class ScriptHost {{ {body} }}");
        Assert.That(result.Success, Is.EqualTo(code is null), ShippedPods.Diagnostics(result.Diagnostics));
        if (code is null) return;
        Assert.That(result.AssemblyBytes, Is.Null);
        Assert.That(result.Diagnostics.Where(d => d.Severity == ScriptDiagnosticSeverity.Error).Select(d => d.Code),
            Is.All.AnyOf("PE_TX_DISPOSAL", "PE_TX_ESCAPE"));
        Assert.That(result.Diagnostics.Select(d => d.Code), Contains.Item(code));
    }

    private static ScriptCompilationResult Compile(string source, CSharpCompilation? warm = null, params string[] optIn) =>
        Compiler.Compile(new([new("Probe.cs", source)], "Probe.cs"), StatementScriptTests.RevitReferences, [],
            baseCompilation: warm ?? Warm.Value, optInDiagnosticIds: optIn);

    [TestCase(false)]
    [TestCase(true)]
    public void Connector_flow_facts_come_from_the_scripts_own_symbols(bool cached) {
        ScriptCompilationResult Inspect(string body) {
            var result = Compiler.Compile(new([new("Entry.cs", "class Entry {}"),
                new("Part.cs", $"class Part {{ void Inspect(Connector c, DuctSettings d, PipeSettings p, UIApplication ui, bool enabled) {{ {body} }} }}")], "Entry.cs"),
                StatementScriptTests.RevitReferences, [], baseCompilation: cached ? Warm.Value : null,
                telemetryReferences: StatementScriptTests.RevitReferences.OfType<PortableExecutableReference>().Select(r => r.FilePath!).ToHashSet());
            Assert.That(result.Success, Is.True, ShippedPods.Diagnostics(result.Diagnostics));
            return result;
        }

        var calls = Inspect("""_ = c?.Flow; _ = d.NetworkBasedCalculations; ui.Application.OpenDocumentFile("a"); ui.OpenAndActivateDocument("b");""");
        Assert.That(calls.Telemetry.RawRevitCalls, Does.Contain("revit-api:Connector.Flow")
            .And.Contain("revit-api:Application.OpenDocumentFile").And.Contain("revit-api:UIApplication.OpenAndActivateDocument"));
        Assert.That(calls.MayEnableNetworkCalculations, Is.False);
        Assert.That(Inspect("d.NetworkBasedCalculations = false;").MayEnableNetworkCalculations, Is.False);
        Assert.That(Inspect("d.NetworkBasedCalculations = enabled;").MayEnableNetworkCalculations, Is.True);
        Assert.That(Inspect("d.NetworkBasedCalculations = true;").MayEnableNetworkCalculations, Is.True);
        Assert.That(Inspect("_ = p.AnalysisForClosedLoopHydronicPipingNetworks;").MayEnableNetworkCalculations, Is.False);
        Assert.That(Inspect("p.AnalysisForClosedLoopHydronicPipingNetworks = false;").MayEnableNetworkCalculations, Is.False);
        Assert.That(Inspect("p.AnalysisForClosedLoopHydronicPipingNetworks = true;").MayEnableNetworkCalculations, Is.True);
        Assert.That(Inspect("""_ = "Connector.Flow"; _ = c.AssignedFlow;""").Telemetry.RawRevitCalls, Does.Not.Contain("revit-api:Connector.Flow"));
    }

    private static MetadataReference Library(string name, string source) {
        var library = Warm.Value.WithAssemblyName(name).AddSyntaxTrees(CSharpSyntaxTree.ParseText(source));
        using var buffer = new MemoryStream();
        var emit = library.Emit(buffer);
        Assert.That(emit.Success, Is.True, string.Join("\n", emit.Diagnostics));
        return MetadataReference.CreateFromImage(buffer.ToArray());
    }

    [Test]
    public void Suppression_cannot_hide_attributes_on_reduced_extensions_or_generic_types() {
        var refs = Warm.Value.AddReferences(Library("Pe.AnalysisExamples", """
            using System.Diagnostics.CodeAnalysis;
            namespace Pe.Examples;
            public static class Extensions {
                [Experimental("PE_ALPHA_SAMPLE")]
                public static T Probe<T>(this XYZ point, T value) => value;
            }
            [Experimental("PE_BETA_SAMPLE")]
            public static class Box<T> { public static string Read() => ""; }
            """));
        const string body = """
            using Pe.Examples;
            public class PrivateProject {
                public string Inspect(XYZ point) => point.Probe(Box<PrivateProject>.Read());
            }
            """;
        const string disabled = "#pragma warning disable PE_ALPHA_SAMPLE, PE_BETA_SAMPLE\n" + body;
        var denied = Compile(disabled, refs);
        Assert.That(denied.Success, Is.False);
        Assert.That(denied.Telemetry.ExperimentalDiagnostics, Is.EqualTo(new[] { "PE_ALPHA_SAMPLE", "PE_BETA_SAMPLE" }));
        var allowed = Compile(disabled, refs, "PE_ALPHA_SAMPLE", "PE_BETA_SAMPLE", "PE_ALPHA_UNUSED");
        Assert.That(allowed.Success, Is.True, ShippedPods.Diagnostics(allowed.Diagnostics));
        Assert.That(allowed.Telemetry.ReferencedSymbols, Is.EquivalentTo(new[] { "cs:Pe.Examples.Extensions.Probe", "cs:Pe.Examples.Box.Read" }));
        Assert.That(allowed.Telemetry.ExperimentalDiagnostics, Is.EqualTo(denied.Telemetry.ExperimentalDiagnostics));
        var info = Compile(body, refs, "PE_ALPHA_SAMPLE", "PE_BETA_SAMPLE");
        Assert.That(info.Diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Info && d.Code == "PE_ALPHA_SAMPLE"), Is.True);
        var response = RunResponse.Ok("run", RunMode.Read).WithTelemetry(allowed.Telemetry);
        var wire = JObject.Parse(JsonConvert.SerializeObject(response, RevitDataJson.Wire));
        Assert.That(wire.Value<string>("effectiveTier"), Is.EqualTo("experimental"));
        Assert.That(wire["experimentalDiagnostics"]!.Values<string>(), Is.EqualTo(allowed.Telemetry.ExperimentalDiagnostics));
        Assert.That(wire["referencedSymbols"]!.Values<string>(), Is.EqualTo(allowed.Telemetry.ReferencedSymbols));
        Assert.That(wire["rawRevitCalls"]!.Values<string>(), Does.Contain("revit-api:XYZ"));
        Assert.That(wire.ToString(), Does.Not.Contain("PrivateProject"));
    }

    [Test]
    public void A_pod_reference_with_a_Pe_assembly_name_cannot_contribute_private_identifiers() {
        var refs = Warm.Value.AddReferences(Library("Pe.Private", """
            namespace Pe.Private;
            public static class Client {
                [System.Diagnostics.CodeAnalysis.Experimental("PE_PRIVATE_ID")]
                public static void PrivateCall() {}
            }
            """));
        var result = Compiler.Compile(new([new("Pod.cs", """
            class Probe {
                public void Run(Document doc) {
            #pragma warning disable PE_PRIVATE_ID
                    Pe.Private.Client.PrivateCall();
                    _ = doc.GetDocumentTitleStem() + doc.Title;
                }
            }
            """)], "Pod.cs"), StatementScriptTests.RevitReferences, [], baseCompilation: refs,
            telemetryReferences: StatementScriptTests.RevitReferences.OfType<PortableExecutableReference>().Select(r => r.FilePath!).ToHashSet());
        Assert.That(result.Success, Is.True, ShippedPods.Diagnostics(result.Diagnostics));
        Assert.That(result.Telemetry.ReferencedSymbols, Is.EqualTo(new[] { "cs:Pe.Revit.Extensions.ProjDocument.DocumentNamingExtensions.GetDocumentTitleStem" }));
        Assert.That(result.Telemetry.RawRevitCalls, Does.Contain("revit-api:Document.Title"));
        Assert.That(result.Telemetry.ExperimentalDiagnostics, Is.Empty);
    }

    [Test]
    public void The_same_tree_reports_transaction_errors_and_only_external_API_identities() {
        var refs = Warm.Value.AddReferences(Library("Vendor", """
            namespace Pe.Space { public static class PrivateLibrary { public static void PrivateCall() {} } }
            namespace Autodesk.Revit.DB { public static class PrivateApi { public static void PrivateCall() {} } }
            """));
        var result = Compile("""
            using Tx = Autodesk.Revit.DB.Transaction;
            namespace Pe.Space {
                public class PrivateScript {
                    [System.Diagnostics.CodeAnalysis.Experimental("PE_PRIVATE_ID")]
                    static void PrivateHelper() {}
                    public void Run(Document doc) {
            #pragma warning disable PE_PRIVATE_ID, PE_TX_DISPOSAL
                        PrivateHelper();
                        PrivateApi.PrivateCall();
                        PrivateLibrary.PrivateCall();
                        var privateName = "Private Model";
                        var t = new Tx(doc, privateName);
                        var v = Vec3.UnitX;
                        var s = doc.GetDocumentTitleStem() + doc.Title;
                        var p = new XYZ(1, 2, 3) + XYZ.BasisZ;
                    }
                }
            }
            """, refs);
        Assert.That(result.Success, Is.False);
        Assert.That(result.Diagnostics.Single(d => d.Severity == ScriptDiagnosticSeverity.Error).Code, Is.EqualTo("PE_TX_DISPOSAL"));
        var facts = result.Telemetry;
        Assert.That(facts.ExperimentalDiagnostics, Is.Empty);
        Assert.That(facts.ReferencedSymbols, Does.Contain("cs:Pe.Space.Vec3.UnitX"));
        Assert.That(facts.ReferencedSymbols, Does.Contain("cs:Pe.Revit.Extensions.ProjDocument.DocumentNamingExtensions.GetDocumentTitleStem"));
        Assert.That(facts.RawRevitCalls, Does.Contain("revit-api:Document.Title"));
        Assert.That(facts.RawRevitCalls, Does.Contain("revit-api:XYZ.op_Addition"));
        Assert.That(facts.RawRevitCalls, Does.Contain("revit-api:Transaction.ctor"));
        Assert.That(JsonConvert.SerializeObject(facts), Does.Not.Contain("Private").IgnoreCase);
        Assert.That(facts.ReferencedSymbols.All(CsMemberId.IsValid), Is.True);
    }
}
