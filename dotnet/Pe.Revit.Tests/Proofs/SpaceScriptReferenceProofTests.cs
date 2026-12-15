using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class SpaceScriptReferenceProofTests {
    [Test]
    public void Inline_script_can_pass_Tri_to_an_overloaded_method(UIApplication ui) {
        // Concat considers IEnumerable<string> during overload resolution, so Roslyn
        // needs Tri's interfaces even though the selected overload takes object.
        const string script = """
            using Pe.Revit.Space;
            var tri = new Tri { Prim = 42 };
            WriteLine(string.Concat(tri));
            """;
        // The script reads no model, but every mode needs a target: ReadOnly for its rollback group and the
        // others by permission validation. A blank project is the smallest target.
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var request = new ExecuteRevitScriptRequest(script);
            var result = RevitScriptExecutionService.CreateDefault(() => ui).Execute(document, request, "tri-" + Guid.NewGuid().ToString("N"));
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded),
                string.Join(Environment.NewLine, result.Diagnostics.Where(d => d.Severity == ScriptDiagnosticSeverity.Error).Select(d => d.Message)));
            Assert.That(result.Output, Does.Contain("Pe.Revit.Space.Tri"));
        } finally { _ = document.Close(false); }
    }
}
