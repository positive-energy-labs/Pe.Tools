using PeSdk.Public.Ui;
using System.Runtime.InteropServices;

namespace Pe.App.Generation.Host;

internal record RuntimeActionResult(
    bool Success,
    string Message
);

internal record RuntimeStatus(
    int ProcessId,
    string? ActiveDocumentTitle,
    int AvailableModuleCount,
    string? RevitVersion,
    string? RuntimeFramework
);

internal static class HostRuntime {
    internal static int ModuleCount { get; set; }

    public static RuntimeStatus GetStatus() {
        var ui = RevitUiSession.CurrentUIApplication;
        var active = ui.GetActiveDocument();
        using var process = Process.GetCurrentProcess();
        return new(process.Id, active?.Title, ModuleCount,
            ui.Application.VersionNumber, RuntimeInformation.FrameworkDescription);
    }
}
