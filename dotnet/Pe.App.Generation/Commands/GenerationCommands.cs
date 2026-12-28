using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Pe.App.Shell;
using Pe.Revit.Global.Services.Aps;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Global.Ui;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Wire;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.Context;
using Pe.Revit.Scripting.References;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using Serilog;
using Serilog.Events;
using System.Diagnostics;
using System.IO;
using System.Text;

namespace Pe.App.Generation.Commands;

internal static class GenerationCommands {
    private const string DefaultWorkspaceKey = "default";
    private const int ListCap = 100;

    internal static Result ExecuteApsAuth(ExternalCommandData commandData, ref string message, ElementSet elements) {
        try {
            new Ballogger()
                .AddDebug(LogEventLevel.Information, new StackFrame(), ApsAuthActions.RevitSignInStatusDetail())
                .Show();
            return Result.Succeeded;
        } catch (Exception ex) {
            new Ballogger().Add(LogEventLevel.Error, null, ex.Message).Show();
            return Result.Failed;
        }
    }

    internal static Result ExecuteCacheParametersService(ExternalCommandData commandData, ref string message, ElementSet elements) {
        try {
            _ = ParametersServiceCache.RefreshAsync().GetAwaiter().GetResult();
            return Result.Succeeded;
        } catch (Exception ex) {
            Log.Error(ex, "[APS Cache] Failed to cache the parameters service payload.");
            message = ex.Message;
            return Result.Failed;
        }
    }

    internal static Result ExecuteCloseModel(ExternalCommandData commandData, ref string message, ElementSet elements) {
        try {
            var ui = commandData.Application;
            var document = ui.ActiveUIDocument?.Document;
            if (document is null) return Result.Cancelled;
            var keyId = DocumentTracker.GetOrBuildDocumentKey(PeAppShell.Documents, document).Id;
            var holdings = DocumentHoldingsReader.Read(document, keyId);
            var isCentral = new FileIdentityGuard().IsCentralFile(document.PathName, holdings.CentralModelPath) == true;
            var isEmpty = !holdings.HasUnsavedChanges && !holdings.HasSavedNotSyncedChanges
                          && holdings.OwnedElementCount == 0 && holdings.CheckedOutWorksetIds.Count == 0;
            var links = BuildCloseLinks(document, holdings, isEmpty, isCentral);
            var dialog = new TaskDialog($"Close {document.Title}") {
                MainInstruction = isEmpty ? $"Close {document.Title}?" : $"You hold work in {document.Title}",
                MainContent = BuildCloseSummary(document, holdings, isEmpty, isCentral),
                ExpandedContent = BuildCloseDetails(holdings),
                CommonButtons = TaskDialogCommonButtons.Cancel,
                DefaultButton = TaskDialogResult.Cancel
            };
            for (var i = 0; i < links.Count; i++) {
                dialog.AddCommandLink(
                    (TaskDialogCommandLinkId)((int)TaskDialogCommandLinkId.CommandLink1 + i),
                    links[i].Title,
                    links[i].Detail);
            }
            var picked = (int)dialog.Show() - (int)TaskDialogResult.CommandLink1;
            if (picked < 0 || picked >= links.Count) return Result.Cancelled;
            ExecuteCloseOutcome(ui, document, links[picked].Outcome);
            return Result.Succeeded;
        } catch (Exception ex) {
            new Ballogger().Add(LogEventLevel.Error, null, $"Close failed; the model is still open. {ex.Message}").Show();
            return Result.Failed;
        }
    }

    internal static Result ExecutePeTools(ExternalCommandData commandData, ref string message, ElementSet elements) {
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
                hostError);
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
                "Bootstrap the default Revit scripting workspace and open it in your default IDE.");
            if (isHostReady) {
                dialog.AddCommandLink(
                    TaskDialogCommandLinkId.CommandLink2,
                    "Open Pe Tools Web UI",
                    "Open the Pe Tools web app (served by the host) in your default browser.");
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

    private enum CloseAction {
        DontSave,
        Save,
        SyncAndReleaseAll,
        SaveAndReleaseUnchanged,
        SaveAndKeepAll,
        DiscardAndReleaseUnchanged
    }

    private sealed record CloseLink(CloseAction Outcome, string Title, string Detail);

    private static List<CloseLink> BuildCloseLinks(Document document, DocumentHoldings h, bool isEmpty, bool isCentral) {
        if (!h.IsWorkshared || h.IsDetached) {
            if (!h.HasUnsavedChanges)
                return [new CloseLink(CloseAction.DontSave, "Close", "Nothing is unsaved.")];
            return string.IsNullOrEmpty(document.PathName)
                ? [new CloseLink(CloseAction.DontSave, "Don't save", "Unsaved changes are lost. This model was never saved to a file.")]
                : [
                    new CloseLink(CloseAction.Save, "Save", "Write the changes to the file."),
                    new CloseLink(CloseAction.DontSave, "Don't save", "Unsaved changes are lost.")
                ];
        }
        if (isEmpty)
            return [new CloseLink(CloseAction.SaveAndKeepAll, "Close", "You hold nothing in this model.")];
        if (isCentral) {
            return [h.HasUnsavedChanges
                ? new CloseLink(CloseAction.DiscardAndReleaseUnchanged, "Close without saving",
                    "Unsaved changes are lost. To keep them, cancel and use Save As to make a new file.")
                : new CloseLink(CloseAction.DiscardAndReleaseUnchanged, "Close", "What you hold and have not changed is given back.")];
        }
        var links = new List<CloseLink> {
            new(CloseAction.SyncAndReleaseAll, "Sync and give back everything",
                $"Your changes go to {CentralLabel(document)}. Nothing stays yours.")
        };
        if (h.OwnedElementCount > 0 || h.CheckedOutWorksetIds.Count > 0) {
            links.Add(new CloseLink(CloseAction.SaveAndReleaseUnchanged, "Save here, give back what hasn't changed",
                "Your changes wait on this PC. Everything not changed since your last sync is given back."));
        }
        links.Add(new CloseLink(CloseAction.SaveAndKeepAll, "Save here, keep everything",
            "Your changes wait on this PC." + (OwnedSummary(h) is { Length: > 0 } owned ? $" You keep {owned}." : "")));
        if (h.HasUnsavedChanges) {
            links.Add(new CloseLink(CloseAction.DiscardAndReleaseUnchanged, "Discard unsaved changes",
                "Unsaved changes are lost. Saved changes stay on this PC. Everything not changed since your last sync is given back."));
        }
        return links;
    }

    private static string BuildCloseSummary(Document document, DocumentHoldings h, bool isEmpty, bool isCentral) {
        if (isEmpty) return "Nothing is unsaved, nothing on this PC waits to sync, and you own nothing.";
        var lines = new List<string>();
        if (h.HasUnsavedChanges) lines.Add("In Revit: unsaved changes");
        if (isCentral) lines.Add("This is the central file, or Revit cannot tell it from one. Saving it would change it for everyone.");
        if (!isCentral && h.HasSavedNotSyncedChanges) lines.Add("On this PC: saved changes, not synced");
        if (!isCentral && h.IsWorkshared && !h.IsDetached && h.AllLocalChangesSavedToCentral is null)
            lines.Add("Warning: whether saved changes on this PC need syncing is unknown. Saving here does not sync them.");
        if (h.OwnedElementCount + h.CheckedOutWorksetIds.Count > 0)
            lines.Add($"In {CentralLabel(document)}: you own {OwnedSummary(h)}");
        return string.Join("\n", lines);
    }

    private static string? BuildCloseDetails(DocumentHoldings h) {
        var rows = h.BorrowedElementIds.Select(id => $"Element · {id}")
            .Concat(h.CheckedOutWorksetIds.Select(ws => $"Workset · {ws}"))
            .ToList();
        if (rows.Count == 0) return null;
        return string.Join("\n", rows.Take(ListCap)) + (rows.Count > ListCap ? $"\n… and {rows.Count - ListCap} more" : "");
    }

    private static string OwnedSummary(DocumentHoldings h) =>
        string.Join(" and ", new[] {
            h.OwnedElementCount > 0 ? $"{h.OwnedElementCount} element{(h.OwnedElementCount == 1 ? "" : "s")}" : null,
            h.CheckedOutWorksetIds.Count > 0 ? $"{h.CheckedOutWorksetIds.Count} workset{(h.CheckedOutWorksetIds.Count == 1 ? "" : "s")}" : null
        }.Where(s => s is not null));

    private static string CentralLabel(Document document) => document.IsModelInCloud ? "the cloud" : "central";

    private static void ExecuteCloseOutcome(UIApplication ui, Document document, CloseAction action) {
        var sandbox = new DocumentSandbox();
        switch (action) {
            case CloseAction.Save:
                sandbox.EnsureNotCentralWrite(document);
                document.Save();
                break;
            case CloseAction.SyncAndReleaseAll: {
                using var transact = new TransactWithCentralOptions();
                using var sync = new SynchronizeWithCentralOptions { SaveLocalBefore = true, SaveLocalAfter = true };
                using var relinquish = new RelinquishOptions(true);
                sync.SetRelinquishOptions(relinquish);
                document.SynchronizeWithCentral(transact, sync);
                break;
            }
            case CloseAction.SaveAndReleaseUnchanged: {
                if (document.IsModified) {
                    sandbox.EnsureNotCentralWrite(document);
                    document.Save();
                }
                using var transact = new TransactWithCentralOptions();
                using var relinquish = new RelinquishOptions(true);
                _ = WorksharingUtils.RelinquishOwnership(document, relinquish, transact);
                break;
            }
            case CloseAction.SaveAndKeepAll:
                if (document.IsModified) {
                    sandbox.EnsureNotCentralWrite(document);
                    document.Save();
                }
                break;
            case CloseAction.DiscardAndReleaseUnchanged:
                if (document.IsWorkshared && !document.IsDetached) {
                    using var transact = new TransactWithCentralOptions();
                    using var relinquish = new RelinquishOptions(true);
                    _ = WorksharingUtils.RelinquishOwnership(document, relinquish, transact);
                }
                break;
        }

        var closeCmd = RevitCommandId.LookupPostableCommandId(PostableCommand.Close);
        if (closeCmd is not null && ui.CanPostCommand(closeCmd))
            ui.PostCommand(closeCmd);
    }

    private static (string? HostUrl, string? Error) EnsureHostReady() {
        var launch = PeAppShell.EnsureHostRunningSlot.TryInvoke(fn => fn(), out var res) && res is not null
            ? res
            : new HostLaunchSummary(false, false, false, "Host launcher is unavailable.");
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
            openPath);
        return new RuntimeActionResult(true, "Opened the default scripting workspace.");
    }

    private static ScriptWorkspaceBootstrapData BootstrapWorkspace(UIApplication uiApplication) {
        var revitVersion = uiApplication.Application.VersionNumber ?? "unknown";
        var targetFramework = int.TryParse(revitVersion, out var revitYear) && revitYear >= 2025
            ? (Environment.Version.Major >= 10 ? "net10.0-windows" : "net8.0-windows")
            : "net48";
        var runtimeAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var bootstrapService = new ScriptWorkspaceBootstrapService(new ScriptProjectGenerator(new CsProjReader()));

        return bootstrapService.Bootstrap(
            DefaultWorkspaceKey,
            revitVersion,
            targetFramework,
            runtimeAssemblyPath);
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

        var launched = PeAppShell.LaunchBrowserRouteSlot.TryInvoke(fn => fn("/"), out var ok) && ok;
        Log.Information("Pe Tools web launch result: Success={Success}", launched);
        return new RuntimeActionResult(
            launched,
            launched
                ? "Opened the Pe Tools web app in your default browser."
                : "Could not open the Pe Tools web app. The host may not be listening yet.");
    }

    private static void ShowActionResult(string actionName, RuntimeActionResult result) {
        Log.Information(
            "Pe Tools app launch completed: ActionName={ActionName}, Success={Success}, Message={Message}",
            actionName,
            result.Success,
            result.Message);
        _ = TaskDialog.Show("Pe Tools", result.Message);
    }

    private static string BuildStatusSummary(RuntimeStatus status, string? hostUrl, string? hostError) {
        var sb = new StringBuilder();
        if (hostUrl is null)
            _ = sb.AppendLine($"Status: {hostError ?? "The local host is not reachable."}");

        _ = sb.AppendLine($"Lane: {ProductRuntimeLayout.Current.LaneName}");
        _ = sb.AppendLine($"Host: {hostUrl ?? "Unavailable"}");
        _ = sb.AppendLine($"Process: {status.ProcessId}");
        _ = sb.AppendLine($"Modules: {status.AvailableModuleCount}");
        _ = sb.AppendLine($"Revit: {status.RevitVersion ?? "Unknown"}");
        _ = sb.AppendLine($"Runtime: {status.RuntimeFramework ?? "Unknown"}");
        _ = sb.AppendLine($"Active document: {status.ActiveDocumentTitle ?? "None"}");
        return sb.ToString();
    }
}
