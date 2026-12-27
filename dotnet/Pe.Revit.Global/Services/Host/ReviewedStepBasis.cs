using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;
using System.Text.Json.Nodes;

namespace Pe.Revit.Global.Services.Host;

internal sealed record ReviewedStepBasis(string DocumentKey, long? Revision, DocumentBasisRef After) : IObserved {
    internal static JsonObject ToJsonObject(DocumentBasis after) {
        var wire = after.ToWire();
        return new JsonObject {
            ["documentKey"] = after.DocumentKeyId,
            ["revision"] = after.Revision,
            ["after"] = new JsonObject {
                ["key"] = wire.Key,
                ["source"] = wire.Source,
                ["fence"] = new JsonObject {
                    ["incarnationId"] = wire.Fence.IncarnationId,
                    ["openId"] = wire.Fence.OpenId,
                    ["keyEpoch"] = wire.Fence.KeyEpoch
                },
                ["revision"] = wire.Revision
            }
        };
    }

    internal static OpRun Attach(OpRun run, DocumentBasis? after) =>
        after is null || run.EvidenceJson is not null
            ? run
            : run with { EvidenceJson = ToJsonObject(after).ToJsonString() };
}
