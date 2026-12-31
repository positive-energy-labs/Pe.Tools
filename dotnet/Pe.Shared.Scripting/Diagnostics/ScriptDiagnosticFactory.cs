using Microsoft.CodeAnalysis;
using Pe.Shared.HostContracts.Scripting;
using System.Diagnostics;
using System.Globalization;
using System.Reflection;

namespace Pe.Shared.Scripting.Diagnostics;

public static class ScriptDiagnosticFactory {
    public static ScriptDiagnostic Info(string stage, string message, string? source = null) =>
        new(stage, ScriptDiagnosticSeverity.Info, message, source);

    public static ScriptDiagnostic Warning(string stage, string message, string? source = null) =>
        new(stage, ScriptDiagnosticSeverity.Warning, message, source);

    public static ScriptDiagnostic Error(string stage, string message, string? source = null) =>
        new(stage, ScriptDiagnosticSeverity.Error, message, source);

    public static ScriptDiagnostic FromException(string stage, Exception error, Assembly? script, string? source = null) {
        var chain = new List<Exception>();
        for (var next = error; next != null; next = next.InnerException) chain.Add(next);
        var at = chain.AsEnumerable().Reverse().SelectMany(each => new StackTrace(each, true).GetFrames() ?? [])
            .FirstOrDefault(frame => frame?.GetFileLineNumber() > 0 && frame.GetMethod()?.Module.Assembly == script);
        return Error(stage, (at is null ? "" : $"{at.GetFileName()}({at.GetFileLineNumber()}): ")
            + string.Join("\nCaused by ", chain.Select(each => $"{each.GetType().FullName}: {each.Message}")), source);
    }

    public static ScriptDiagnostic FromRoslynDiagnostic(Diagnostic diagnostic, string hint) {
        var severity = diagnostic.Severity switch {
            DiagnosticSeverity.Info => ScriptDiagnosticSeverity.Info,
            DiagnosticSeverity.Warning => ScriptDiagnosticSeverity.Warning,
            DiagnosticSeverity.Error => ScriptDiagnosticSeverity.Error,
            _ => ScriptDiagnosticSeverity.Info
        };

        return new ScriptDiagnostic(
            "compile",
            severity,
            diagnostic.ToString() + hint + (diagnostic.Id == "CS0119" && diagnostic.GetMessage(CultureInfo.InvariantCulture).Contains("PeScriptContainer.Result(")
                ? ". In a script, Result(...) returns the script's answer. Write Autodesk.Revit.UI.Result for the Revit type." : ""),
            diagnostic.Location.SourceTree?.FilePath,
            diagnostic.Id
        );
    }
}
