using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Pe.App.Shell;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using System.Globalization;
using GlobalCommands = Pe.Revit.Global.Lib.Commands;
using GlobalRibbon = Pe.Revit.Global.Ui.Ribbon;

namespace Pe.App.Generation.Host;

internal static class FindUiPortService {
    internal static FindUiPortHandler CreateHandler(RevitTaskQueue queue, IUiDocumentTracker documents) =>
        (request, isCurrent, onAdmit, ct) => ExecuteAsync(queue, documents, request, isCurrent, onAdmit, ct);

    private static async Task<FindUiReply> ExecuteAsync(
        RevitTaskQueue queue,
        IUiDocumentTracker documents,
        FindUiRequest request,
        Func<bool> isCurrent,
        Action? onAdmit,
        CancellationToken ct
    ) {
        if (request.Action == FindUiActionKind.FocusReturn) {
            onAdmit?.Invoke();
            return FindUiReply.Succeeded();
        }

        try {
            var pending = queue.InvokeAsync((uiApp, token) => {
                if (!isCurrent())
                    return FindUiReply.Refused("StalePage", "The One Find page changed.");
                token.ThrowIfCancellationRequested();
                (documents as UiDocumentTracker)?.SyncWithUiApplication(uiApp);

                var activeUi = uiApp.ActiveUIDocument;
                var doc = activeUi?.Document;
                var openId = doc is null
                    ? null
                    : documents.TryGet(doc)?.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
                if (openId != request.ExpectedOpenId || (doc is not null && openId is null))
                    return FindUiReply.Refused("stale-fence", "The active Revit document changed. Reopen One Find.");

                if (activeUi is null || doc is null)
                    return FindUiReply.Refused("NoDocument", "Open a Revit document to run this UI action.");

                return request.Action switch {
                    FindUiActionKind.Navigate => ExecuteNavigate(activeUi, doc, request.Navigate),
                    FindUiActionKind.Handoff => ExecuteHandoff(uiApp, request.Handoff),
                    _ => FindUiReply.Refused("UnsupportedFindUiAction", "Unsupported One Find UI action.")
                };
            }, timeout: null, cancellationToken: ct);

            if (!pending.IsCompleted)
                onAdmit?.Invoke();
            return await pending.ConfigureAwait(false);
        } catch (OperationCanceledException) {
            return FindUiReply.Cancelled("The One Find UI action was cancelled.");
        } catch (TimeoutException ex) {
            return FindUiReply.Failed(PeErrorCodes.Timeout, ex.Message);
        } catch (Exception ex) {
            return FindUiReply.Failed(ex.GetType().Name, ex.Message);
        }
    }

    private static FindUiReply ExecuteNavigate(UIDocument ui, Document doc, FindUiNavigateArgs? args) {
        if (args is null)
            return FindUiReply.Refused("InvalidRequest", "Navigate arguments are required.");

        var targets = doc.ResolveShowTargets(args.ElementIds ?? []);
        if (targets.Issues.Count > 0 || targets.Missing.Count > 0)
            return FindUiReply.Refused("InvalidRequest", "One or more requested elements are unavailable in the active document.");

        if (args.ViewId is { } viewId) {
            if (doc.GetElement(viewId.ToElementId()) is not View { IsTemplate: false } view)
                return FindUiReply.Refused("InvalidRequest", $"View {viewId} is unavailable in the active document.");
            if (ui.ActiveView.Id != view.Id)
                ui.ActiveView = view;
        }

        if (args.ElementIds is not null)
            ui.Selection.SetElementIds(targets.Resolved);

        var data = new RevitNavigateData(
            ui.ActiveView.Id.Value(),
            ui.Selection.GetElementIds().Select(id => id.Value()).ToArray()
        );
        return FindUiReply.Succeeded(JsonConvert.SerializeObject(data, RevitDataJson.Wire));
    }

    private static FindUiReply ExecuteHandoff(UIApplication uiApp, FindUiHandoffArgs? args) {
        if (args is null || string.IsNullOrWhiteSpace(args.CommandId))
            return FindUiReply.Refused("InvalidRequest", "Command ID is required.");

        var (commandId, refusal) = GlobalRibbon.ResolvePostableCommand(uiApp, args.CommandId);
        if (commandId is null)
            return FindUiReply.Refused("RibbonCommandUnavailable", refusal?.Message ?? "This ribbon command is unavailable.");

        var (posted, error) = GlobalCommands.Post(uiApp, commandId);
        if (!posted)
            return FindUiReply.Refused("RibbonCommandUnavailable", error?.Message ?? "Revit could not post that command.");

        return FindUiReply.Succeeded(JsonConvert.SerializeObject(new RibbonCommandPostData(args.CommandId), RevitDataJson.Wire));
    }
}
