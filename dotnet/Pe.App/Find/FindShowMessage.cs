using Pe.Shared.RevitData;
using System.Text.Json.Nodes;

namespace Pe.App.Find;

internal static class FindShowMessage {
    internal static string Serialize(int sequence, string? documentKey, string? session, DocumentOpenFence? fence) {
        var obj = new JsonObject {
            ["kind"] = "pe.find.show",
            ["seq"] = sequence,
            ["docKey"] = documentKey,
            ["session"] = session,
            ["fence"] = fence == null
                ? null
                : new JsonObject {
                    ["incarnationId"] = fence.IncarnationId,
                    ["openId"] = fence.OpenId,
                    ["keyEpoch"] = fence.KeyEpoch
                }
        };
        return obj.ToJsonString();
    }
}
