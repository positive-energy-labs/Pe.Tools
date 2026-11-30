using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Scripting.Pods;
using Pe.Revit.Ui.Core;
using Pe.Shared.HostContracts.Operations;
using System.IO;

namespace Pe.App.Host;

/// <summary>
///     The one edge every engine crosses before it opens a family document or writes to a model.
///     User verdict (2026-09-17): the engine always handles Revit warnings, never shows a modal, and the
///     receipt records them. A modal is not a decision the engine may hand to whoever happens to be at the
///     keyboard — a headless session has nobody, and an agent session has somebody who did not ask.
///     The failures lane is already owned per document (`FamilyVisit`, `ReadFamilyCopy`, and now
///     `schedule.apply`); the dialog lane is `RevitDialogs.NoModal`, which host reads use too; this edge owns
///     the pre-edit refusals, so nothing double-handles one `FailuresProcessing` event.
/// </summary>
internal static class EngineEdge {
    internal static Task<T> RunDocumentEffectAsync<T>(Document admitted, Func<Document, T> run, CancellationToken cancellationToken) {
        var act = admitted.CaptureQueuedAct(Refuse);
        return PaletteThreading.RunRevitEffectAsync(
            () => run(act.ResolveQueuedAct(RevitUiSession.CurrentUIApplication, cancellationToken, Refuse)),
            cancellationToken);

        static BridgeOperationException Refuse(string code) {
            const string message = "The admitted document no longer resolves at its execution fence.";
            return BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue("$", code, message, null)]);
        }
    }

    /// <summary>
    ///     A workshared model whose central is unreachable blocks mid-edit on a Revit TaskDialog
    ///     (w4-revit defect 18). Refuse before editing: the answer is the user's, and it is not "Cancel".
    /// </summary>
    internal static void RequireReachableCentral(Document document) {
        if (!document.IsWorkshared || document.IsDetached) return;
        var central = document.GetWorksharingCentralModelPath();
        if (central is null)
            throw BridgeOperationExceptions.Conflict(
                $"'{document.Title}' is workshared and names no central model. Reconnect it or open a detached copy; an engine never answers a Revit modal for you.");
        // A cloud or Revit Server central answers reachability itself, without a modal.
        if (central.ServerPath) return;
        var path = ModelPathUtils.ConvertModelPathToUserVisiblePath(central);
        if (!File.Exists(path))
            throw BridgeOperationExceptions.Conflict(
                $"'{document.Title}' is workshared and its central '{path}' is unreachable. Reconnect to it or work on a detached copy.");
    }

    /// <summary>The run file the verdict asks for: what Revit said, and what the engine answered.</summary>
    internal static IEnumerable<(string name, byte[] bytes)> WarningsOutput(IReadOnlyCollection<(bool IsError, string Message)> handled) =>
        handled.Count == 0 ? [] : [("warnings.json", System.Text.Encoding.UTF8.GetBytes(
            Newtonsoft.Json.JsonConvert.SerializeObject(handled.Select(h => new { severity = h.IsError ? "error" : "warning", message = h.Message }),
                Newtonsoft.Json.Formatting.Indented)))];

    /// <summary>
    ///     The run's first write, before any effect. Captured bytes that disagree with their hash, or a root pod that
    ///     does not resolve, refuse the call here and only here: nothing after an effect maps to a refusal.
    /// </summary>
    internal static (string Run, List<string> Inputs) StartRun(PodComposedSource source, object metadata, string consumedJson, string? planActionId = null, ScriptPodPreparationService? pods = null) {
        try { return PodRuns.StartComposedRun(source, metadata, consumedJson, planActionId, pods); }
        catch (InvalidDataException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    /// <summary>
    ///     The document a run acts on, named by its SDK key (ADR 0060): a run input outlives the open, and a key still
    ///     addresses the document after it. The fence beside it is evidence of the exact open and process evidence
    ///     stays its own field; neither names the document.
    /// </summary>
    internal static object RunTarget(Document document) {
        var hasKey = PeDocumentIdentity.TryGetKey(document, out var key);
        var hasFence = document.TryGetOpenLifetime(out _, out var fence);
        return new {
            kind = document.IsFamilyDocument ? "family-document" : "project-document",
            key = hasKey ? key.Value : null,
            fence = hasFence ? new { incarnationId = fence.IncarnationId, openId = fence.OpenId, keyEpoch = fence.KeyEpoch } : null,
            document.Title,
            path = string.IsNullOrWhiteSpace(document.PathName) ? null : document.PathName,
            process = ProcessEvidence(),
            unavailableEvidence = new[] { hasKey ? null : "document key", hasFence ? null : "open fence" }.OfType<string>().ToArray()
        };
    }

    internal static object ProcessEvidence() {
        using var process = System.Diagnostics.Process.GetCurrentProcess();
        return new { processId = process.Id, processStartUtc = process.StartTime.ToUniversalTime() };
    }
}
