using Autodesk.Revit.DB;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Scripting.Pods;
using Pe.Shared.HostContracts.Operations;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Pe.App.Host;

internal static class EngineEdge {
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

    internal static IEnumerable<(string name, byte[] bytes)> WarningsOutput(IReadOnlyCollection<(bool IsError, string Message)> handled) {
        if (handled.Count == 0) return [];
        var array = new JsonArray();
        foreach (var h in handled) {
            array.Add(new JsonObject {
                ["severity"] = h.IsError ? "error" : "warning",
                ["message"] = h.Message
            });
        }
        return [("warnings.json", Encoding.UTF8.GetBytes(array.ToJsonString(new JsonSerializerOptions { WriteIndented = true })))];
    }

    internal static (string Run, List<string> Inputs) StartRun(
        PodComposedSource source,
        JObject metadata,
        string consumedJson,
        string? planActionId = null,
        ScriptPodPreparationService? pods = null) {
        try { return PodRuns.StartComposedRun(source, metadata, consumedJson, planActionId, pods); }
        catch (InvalidDataException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    internal static JObject RunTarget(Document document) {
        var hasKey = document.TryGetDocumentKey(out var key);
        var hasFence = document.TryGetOpenLifetime(out _, out var fence);
        var unavailable = new JArray();
        if (!hasKey) unavailable.Add("document key");
        if (!hasFence) unavailable.Add("open fence");
        return new JObject {
            ["kind"] = document.IsFamilyDocument ? "family-document" : "project-document",
            ["key"] = hasKey ? key.Id : null,
            ["fence"] = hasFence
                ? new JObject {
                    ["incarnationId"] = fence.OpenIncarnationId,
                    ["openId"] = fence.OpenSequence.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    ["keyEpoch"] = 0
                }
                : null,
            ["title"] = document.Title,
            ["path"] = string.IsNullOrWhiteSpace(document.PathName) ? null : document.PathName,
            ["process"] = ProcessEvidence(),
            ["unavailableEvidence"] = unavailable
        };
    }

    internal static JObject ProcessEvidence() {
        using var process = System.Diagnostics.Process.GetCurrentProcess();
        return new JObject {
            ["processId"] = process.Id,
            ["processStartUtc"] = process.StartTime.ToUniversalTime()
        };
    }
}
