using Microsoft.CodeAnalysis;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Diagnostics;
using Pe.Shared.Scripting.Execution;
using System.Reflection;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class ScriptFailureTextTests {
    private const string Stopped = "The script ran past its 180 second limit and was stopped.";
    private const string Unknown = "Pe.Tools cannot tell which changes Revit kept, so read the model before running it again.";

    [Test]
    public void A_compile_failure_gives_every_error_and_no_noise() {
        var noise = Enumerable.Range(0, 200).Select(index => ScriptDiagnosticFactory.Info("resolve", $"Resolved reference hint path: {index}"));
        var compiled = Compile("var a = Missing;\nResult(1);\nvar b = Absent;", "protected void Result(object? value) { }");
        Assert.That(ScriptFailureText.Of(Failed(ScriptExecutionStatus.CompilationFailed, [.. noise, .. compiled.Diagnostics,
            ScriptDiagnosticFactory.Warning("authoring", "a hint")])), Is.EqualTo(
            "Snippet.cs(1,9): error CS0103: The name 'Missing' does not exist in the current context"
            + "\nSnippet.cs(3,9): error CS0103: The name 'Absent' does not exist in the current context"));
        Assert.That(compiled.Diagnostics.Where(d => d.Severity == ScriptDiagnosticSeverity.Error).Select(d => d.Code), Is.EqualTo(new[] { "CS0103", "CS0103" }));
    }

    [Test]
    public void The_Revit_Result_type_hidden_by_our_method_says_what_to_write() {
        var errors = ShippedPods.Diagnostics(Compile("var ok = Result.Succeeded;", "protected void Result(object? value) { }").Diagnostics);
        Assert.That(errors, Does.Contain("CS0119").And.EndsWith("Write Autodesk.Revit.UI.Result for the Revit type."));
    }

    [Test]
    public void A_runtime_failure_after_a_commit_gives_what_was_kept_and_the_line_that_threw() {
        var thrown = Throw("""
            Transact(() => { });
            Transact(() => {
                throw new System.InvalidOperationException("No level", new System.ArgumentException("Bad name"));
            });
            """);
        Assert.That(ScriptFailureText.Of(Failed(ScriptExecutionStatus.RuntimeFailed, [thrown], "InlineScript", Changes(true))), Is.EqualTo(
            "Revit kept: 2 added, 1 modified, 0 deleted (transactions: Add walls, Rename)."
            + "\nSnippet.cs(3): System.InvalidOperationException: No level\nCaused by System.ArgumentException: Bad name"));
    }

    [Test]
    public void An_exception_in_a_library_names_the_script_line_that_called_it() =>
        Assert.That(Throw("var one = 1;\nint.Parse(\"x\");").Message, Does.StartWith("Snippet.cs(2): System.FormatException: "));

    [Test]
    public void Kept_changes_are_never_guessed() {
        var stopped = ScriptDiagnosticFactory.Error("cancel", Stopped);
        string Say(WriteReceipt? changes, string? ran = "InlineScript") =>
            ScriptFailureText.Of(Failed(ScriptExecutionStatus.TimedOut, [stopped], ran, changes)).Split('\n')[0];
        OtherDocumentChange Family(bool? kept) => new("family:1", "open-2", "Chair", ["Add type"], 1, 0, 0, kept);
        Assert.Multiple(() => {
            Assert.That(Say(null, null), Is.EqualTo(Stopped), "it never started, so there is nothing kept to say");
            Assert.That(Say(null), Is.EqualTo(Unknown), "it ran and nothing was recorded");
            Assert.That(Say(Changes(false)), Is.EqualTo(Stopped));
            Assert.That(Say(Changes(null)), Is.EqualTo(Unknown));
            Assert.That(Say(Changes(false) with { OtherDocuments = [Family(null)] }), Is.EqualTo(Unknown));
            Assert.That(Say(Changes(false) with { OtherDocuments = [Family(true)] }),
                Is.EqualTo("Revit kept: 1 added, 0 modified, 0 deleted in 'Chair' (transactions: Add type)."));
        });
    }

    private static WriteReceipt Changes(bool? kept) => new(new([], 2, 0), new([], 1, 0), new([], 0, 0), ["Add walls", "Rename"],
        kept, "", false, null, null, []);

    private static ExecuteRevitScriptData Failed(ScriptExecutionStatus status, List<ScriptDiagnostic> diagnostics,
        string? container = null, WriteReceipt? changes = null) =>
        new(status, "", diagnostics, "2026", "net8.0-windows", container, "run", Changes: changes);

    private static ScriptDiagnostic Throw(string script) {
        var compiled = Compile(script, "protected void Transact(System.Action edit) => edit();");
        Assert.That(compiled.Success, Is.True, ShippedPods.Diagnostics(compiled.Diagnostics));
        var assembly = Assembly.Load(compiled.AssemblyBytes!);
        var container = Activator.CreateInstance(assembly.GetType("InlineScript", throwOnError: true)!)!;
        try {
            ((Action)container.GetType().GetMethod("Execute")!.CreateDelegate(typeof(Action), container))();
        } catch (Exception error) {
            return ScriptDiagnosticFactory.FromException("runtime", error, assembly);
        }
        throw new AssertionException("The script did not throw.");
    }

    private static ScriptCompilationResult Compile(string script, string members) => new ScriptCompilationService([]).Compile(new([
        new("Snippet.cs", new ScriptEntryPointResolver("PeScriptContainer").WrapStatementBody(script)),
        new("Container.cs", $"#nullable enable\npublic abstract class PeScriptContainer {{ public abstract void Execute(); {members} }}")
    ], "Snippet.cs"), [MetadataReference.CreateFromFile(typeof(object).Assembly.Location)], []);
}
