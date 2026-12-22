using Autodesk.Revit.DB;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Scripting.Pods;
using Pe.Shared.HostContracts.Operations;
using System.IO;

namespace Pe.App.Host;

internal static class EngineEdge {
    // FOOTGUN: Editing a workshared model with an unreachable central file blocks Revit on a modal dialog.
    internal static void RequireReachableCentral(Document document) {
        if (!document.IsWorkshared || document.IsDetached) return;
        var central = document.GetWorksharingCentralModelPath();
        if (central is null)
            throw BridgeOperationExceptions.Conflict(
                $"'{document.Title}' is workshared and names no central model. Reconnect it or open a detached copy; an engine never answers a Revit modal for you.");
        if (central.ServerPath) return;
        var path = ModelPathUtils.ConvertModelPathToUserVisiblePath(central);
        if (!File.Exists(path))
            throw BridgeOperationExceptions.Conflict(
                $"'{document.Title}' is workshared and its central '{path}' is unreachable. Reconnect to it or work on a detached copy.");
    }

    internal static IEnumerable<(string name, byte[] bytes)> WarningsOutput(IReadOnlyCollection<(bool IsError, string Message)> handled) =>
        handled.Count == 0 ? [] : [("warnings.json", System.Text.Encoding.UTF8.GetBytes(
            Newtonsoft.Json.JsonConvert.SerializeObject(handled.Select(h => new { severity = h.IsError ? "error" : "warning", message = h.Message }),
                Newtonsoft.Json.Formatting.Indented)))];

    internal static (string Run, List<string> Inputs) StartRun(PodComposedSource source, object metadata, string consumedJson, string? planActionId = null, ScriptPodPreparationService? pods = null) {
        try { return PodRuns.StartComposedRun(source, metadata, consumedJson, planActionId, pods); }
        catch (InvalidDataException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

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
