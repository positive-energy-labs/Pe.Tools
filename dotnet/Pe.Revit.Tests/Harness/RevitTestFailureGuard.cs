using Autodesk.Revit.DB.Events;
using Pe.Revit.Failures;

namespace Pe.Revit.Tests;

internal static class RevitTestFailureGuard {
    private static bool _installed;

    public static void EnsureInstalled(Application application) {
        if (_installed)
            return;

        _installed = true;
        application.FailuresProcessing += OnFailuresProcessing;
    }

    private static bool _suspended;

    public static IDisposable Suspend() {
        _suspended = true;
        return new Resume();
    }

    private sealed class Resume : IDisposable {
        public void Dispose() => _suspended = false;
    }

    private static void OnFailuresProcessing(object? _, FailuresProcessingEventArgs args) {
        if (_suspended)
            return;
        var accessor = args.GetFailuresAccessor();
        if (accessor == null)
            return;

        var diagnostics = new List<(bool IsError, string Message)>();
        var result = PeToolsFailureHandling.RejectErrors(accessor, diagnostics);
        foreach (var (_, message) in diagnostics)
            Console.WriteLine($"[{nameof(RevitTestFailureGuard)}] {message}");

        if (result == FailureProcessingResult.ProceedWithRollBack)
            accessor.SetFailureHandlingOptions(accessor.GetFailureHandlingOptions().SetClearAfterRollback(true));
        args.SetProcessingResult(result);
    }
}
