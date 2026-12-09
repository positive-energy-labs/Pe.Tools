using Newtonsoft.Json;
using Pe.Shared.RevitData;

namespace Pe.App.Find;

internal static class FindShowMessage {
    internal static string Serialize(int sequence, string? documentKey, string? session, DocumentOpenFence? fence) =>
        JsonConvert.SerializeObject(new {
            kind = "pe.find.show",
            seq = sequence,
            docKey = documentKey,
            session,
            fence = fence == null ? null : new { incarnationId = fence.IncarnationId, openId = fence.OpenId, keyEpoch = fence.KeyEpoch }
        });
}
