using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.App.Host;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.Context;
using Pe.Revit.Scripting.References;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.RevitVersions;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.IO;
using System.Text;

namespace Pe.App.Commands.PeTools;

[Transaction(TransactionMode.Manual)]
public class CmdPeTools : IExternalCommand {
    private const string DefaultWorkspaceKey = "default";

    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements) {
        try {
            var status = HostRuntime.GetStatus();
            var (hostUrl, hostError) = EnsureHostReady();
            var isHostReady = hostUrl is not null;
            Log.Information(
                "Pe Tools command opened: HostReady={HostReady}, HostUrl={HostUrl}, Modules={ModuleCount}, ActiveDocument={ActiveDocumentTitle}, Error={HostError}",
                isHostReady,
                hostUrl,
                status.AvailableModuleCount,
                status.ActiveDocumentTitle,
                hostError
            );
            var dialog = new TaskDialog("Pe Tools Launcher") {
                MainInstruction = isHostReady
                    ? "Pe Tools Host: Ready"
                    : "Pe Tools Host: Unavailable",
                MainContent = BuildStatusSummary(status, hostUrl, hostError),
                CommonButtons = TaskDialogCommonButtons.Close,
                FooterText = isHostReady
                    ? "Operations run through the SDK bridge while Revit is running."
                    : "Opening Pe Tools attempts to start the local host automatically."
            };

            dialog.AddCommandLink(
                TaskDialogCommandLinkId.CommandLink1,
                "Open Scripting Workspace",
                "Bootstrap the default Revit scripting workspace and open it in your default IDE."
            );
            if (isHostReady) {
                dialog.AddCommandLink(
                    TaskDialogCommandLinkId.CommandLink2,
                    "Open Pe Tools Web UI",
                    "Open the Pe Tools web app (served by the host) in your default browser."
                );
            }

            var result = dialog.Show();
            switch (result) {
            case TaskDialogResult.CommandLink1:
                ShowActionResult("Scripting Workspace", OpenScriptingWorkspace(commandData.Application));
                break;
            case TaskDialogResult.CommandLink2:
                ShowActionResult("Pe Tools Web", OpenPeToolsBrowser());
                break;
            }

            return Result.Succeeded;
        } catch (Exception ex) {
            Log.Error(ex, "Pe Tools command failed.");
            message = ex.Message;
            return Result.Failed;
        }
    }

    private static (string? HostUrl, string? Error) EnsureHostReady() {
        var launch = TsHostLauncher.EnsureRunning();
        try {
            return (HostEndpoint.ResolveHostBaseUrl(), null);
        } catch (Exception ex) {
            return (null, launch.Success || launch.WatcherOwnsStartup ? ex.Message : $"{ex.Message} ({launch.Message})");
        }
    }

    internal static RuntimeActionResult OpenScriptingWorkspace(UIApplication uiApplication) {
        var bootstrapResult = BootstrapWorkspace(uiApplication);
        var openPath = ResolveOpenPath(bootstrapResult);
        if (!FileUtils.OpenInDefaultApp(openPath)) {
            var openFailureMessage = $"Bootstrapped the scripting workspace but could not open:\n{openPath}";
            Log.Warning("Revit scripting workspace command could not open path: {Path}", openPath);
            return new RuntimeActionResult(false, openFailureMessage);
        }

        Log.Information(
            "Revit scripting workspace command opened workspace target: Workspace={WorkspaceKey}, Path={Path}",
            bootstrapResult.WorkspaceKey,
            openPath
        );
        return new RuntimeActionResult(true, "Opened the default scripting workspace.");
    }

    private static ScriptWorkspaceBootstrapData BootstrapWorkspace(UIApplication uiApplication) {
        var revitVersion = uiApplication.Application.VersionNumber ?? "unknown";
        var targetFramework = RevitVersionCatalog.ResolveTargetFramework(revitVersion);
        var runtimeAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var bootstrapService = new ScriptWorkspaceBootstrapService(new ScriptProjectGenerator(new CsProjReader()));

        return bootstrapService.Bootstrap(
            DefaultWorkspaceKey,
            revitVersion,
            targetFramework,
            runtimeAssemblyPath
        );
    }

    private static string ResolveOpenPath(ScriptWorkspaceBootstrapData bootstrapResult) {
        if (!string.IsNullOrWhiteSpace(bootstrapResult.ProjectFilePath) && File.Exists(bootstrapResult.ProjectFilePath))
            return bootstrapResult.ProjectFilePath;

        if (!string.IsNullOrWhiteSpace(bootstrapResult.WorkspaceRootPath))
            return bootstrapResult.WorkspaceRootPath;

        throw new InvalidOperationException("Bootstrap did not return a valid workspace path.");
    }

    private static RuntimeActionResult OpenPeToolsBrowser() {
        Log.Information("Pe Tools command selected action: Open Pe Tools Web");
        var (hostUrl, error) = EnsureHostReady();
        if (hostUrl is null)
            return new RuntimeActionResult(false, error ?? "Could not reach the Pe Tools host.");

        var launched = PeToolsBrowser.TryLaunchRoute("/");
        Log.Information("Pe Tools web launch result: Success={Success}", launched);
        return new RuntimeActionResult(
            launched,
            launched
                ? "Opened the Pe Tools web app in your default browser."
                : "Could not open the Pe Tools web app. The host may not be listening yet."
        );
    }

    private static void ShowActionResult(string actionName, RuntimeActionResult result) {
        Log.Information(
            "Pe Tools app launch completed: ActionName={ActionName}, Success={Success}, Message={Message}",
            actionName,
            result.Success,
            result.Message
        );
        _ = TaskDialog.Show("Pe Tools", result.Message);
    }

    private static string BuildStatusSummary(RuntimeStatus status, string? hostUrl, string? hostError) {
        var sb = new StringBuilder();
        if (hostUrl is null)
            _ = sb.AppendLine($"Status: {hostError ?? "The local host is not reachable."}");

        // Which Pe.App this Revit session loaded (dev = self-hosted checkout; installed = loader shim).
        // Fixed at add-in startup, so it also tells you which host lane the launcher resolves.
        _ = sb.AppendLine($"Lane: {TsHostLauncher.Lane}");
        _ = sb.AppendLine($"Host: {hostUrl ?? "Unavailable"}");
        _ = sb.AppendLine($"Process: {status.ProcessId}");
        _ = sb.AppendLine($"Modules: {status.AvailableModuleCount}");
        _ = sb.AppendLine($"Revit: {status.RevitVersion ?? "Unknown"}");
        _ = sb.AppendLine($"Runtime: {status.RuntimeFramework ?? "Unknown"}");
        _ = sb.AppendLine($"Active document: {status.ActiveDocumentTitle ?? "None"}");
        return sb.ToString();
    }
}
