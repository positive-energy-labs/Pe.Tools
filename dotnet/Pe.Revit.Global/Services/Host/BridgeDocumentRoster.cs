using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Global.Services.Host;

internal static class BridgeDocumentRoster {
    internal static LiveDocument? SelectActive(IReadOnlyList<LiveDocument> documents, string? activeOpenId) =>
        documents.FirstOrDefault(row => row.Fence.OpenId == activeOpenId);
}
