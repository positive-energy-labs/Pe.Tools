using Newtonsoft.Json;
using Pe.App.Shell;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using System.Globalization;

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
                    var target = new RevitDocument(doc);
                    object result = req.Action switch {
                        FindUiActionKind.Navigate when req.Navigate is { } nav =>
                            RevitDataRequestService.NavigateCore(new(nav.ViewId, nav.ElementIds), target, new Navigate(doc)),
                        FindUiActionKind.Handoff when req.Handoff is { } post && !string.IsNullOrWhiteSpace(post.CommandId) =>
                            RevitDataRequestService.PostRibbonCommand(new(post.CommandId), target, new Handoff(doc)),
                        _ => throw BridgeOperationExceptions.BadRequest("Invalid One Find UI action.")
                    };
                    return FindUiReply.Succeeded(JsonConvert.SerializeObject(result, RevitDataJson.Wire));
                }, timeout: null, cancellationToken: ct);
                if (!pending.IsCompleted) onAdmit?.Invoke();
                return await pending.ConfigureAwait(false);
            } catch (OperationCanceledException) { return FindUiReply.Cancelled("The One Find UI action was cancelled."); }
            catch (BridgeOperationException ex) { return FindUiReply.Refused(ex.Issues.FirstOrDefault()?.Code ?? "InvalidRequest", ex.Message); }
            catch (TimeoutException ex) { return FindUiReply.Failed(PeErrorCodes.Timeout, ex.Message); }
            catch (Exception ex) { return FindUiReply.Failed(ex.GetType().Name, ex.Message); }
        };
}
