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
        async (req, isCurrent, onAdmit, ct) => {
            if (req.Action == FindUiActionKind.FocusReturn) { onAdmit?.Invoke(); return FindUiReply.Succeeded(); }
            try {
                var pending = queue.InvokeAsync((uiApp, token) => {
                    if (!isCurrent()) return FindUiReply.Refused("StalePage", "The One Find page changed.");
                    token.ThrowIfCancellationRequested();
                    (documents as UiDocumentTracker)?.SyncWithUiApplication(uiApp);
                    var ui = uiApp.ActiveUIDocument;
                    var doc = ui?.Document;
                    var openId = doc is null ? null : documents.TryGet(doc)?.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
                    if (openId != req.ExpectedOpenId || (doc is not null && openId is null))
                        return FindUiReply.Refused("stale-fence", "The active Revit document changed. Reopen One Find.");
                    if (ui is null || doc is null) return FindUiReply.Refused("NoDocument", "Open a Revit document to run this UI action.");
                    return req.Action == FindUiActionKind.Navigate ? Navigate(ui, doc, req.Navigate)
                        : req.Action == FindUiActionKind.Handoff ? Handoff(uiApp, req.Handoff)
                        : FindUiReply.Refused("UnsupportedFindUiAction", "Unsupported One Find UI action.");
                }, timeout: null, cancellationToken: ct);
                if (!pending.IsCompleted) onAdmit?.Invoke();
                return await pending.ConfigureAwait(false);
            } catch (OperationCanceledException) { return FindUiReply.Cancelled("The One Find UI action was cancelled."); }
            catch (TimeoutException ex) { return FindUiReply.Failed(PeErrorCodes.Timeout, ex.Message); }
            catch (Exception ex) { return FindUiReply.Failed(ex.GetType().Name, ex.Message); }
        };

    private static FindUiReply Navigate(UIDocument ui, Document doc, FindUiNavigateArgs? args) {
        if (args is null) return FindUiReply.Refused("InvalidRequest", "Navigate arguments are required.");
        var targets = doc.ResolveShowTargets(args.ElementIds ?? []);
        if (targets.Issues.Count > 0 || targets.Missing.Count > 0) return FindUiReply.Refused("InvalidRequest", "Requested elements are unavailable in the active document.");
        if (args.ViewId is { } viewId) {
            if (doc.GetElement(viewId.ToElementId()) is not View { IsTemplate: false } view) return FindUiReply.Refused("InvalidRequest", $"View {viewId} is unavailable.");
            if (ui.ActiveView.Id != view.Id) ui.ActiveView = view;
        }
        if (args.ElementIds is not null) ui.Selection.SetElementIds(targets.Resolved);
        return FindUiReply.Succeeded(JsonConvert.SerializeObject(new RevitNavigateData(ui.ActiveView.Id.Value(), ui.Selection.GetElementIds().Select(id => id.Value()).ToArray()), RevitDataJson.Wire));
    }

    private static FindUiReply Handoff(UIApplication uiApp, FindUiHandoffArgs? args) {
        if (args is null || string.IsNullOrWhiteSpace(args.CommandId)) return FindUiReply.Refused("InvalidRequest", "Command ID is required.");
        var (id, refusal) = GlobalRibbon.ResolvePostableCommand(uiApp, args.CommandId);
        if (id is null) return FindUiReply.Refused("RibbonCommandUnavailable", refusal?.Message ?? "This ribbon command is unavailable.");
        var (posted, error) = GlobalCommands.Post(uiApp, id);
        return posted ? FindUiReply.Succeeded(JsonConvert.SerializeObject(new RibbonCommandPostData(args.CommandId), RevitDataJson.Wire))
            : FindUiReply.Refused("RibbonCommandUnavailable", error?.Message ?? "Revit could not post that command.");
    }
}
