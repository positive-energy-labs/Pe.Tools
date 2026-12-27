using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;

namespace Pe.Revit.Global.Services.Host;

internal sealed record ReviewedStepBasis(string DocumentKey, long? Revision, DocumentBasisRef After) : IObserved {
    internal static JObject ToJsonObject(DocumentBasis after) {
        var wire = after.ToWire();
        return new JObject {
            ["documentKey"] = after.DocumentKeyId,
            ["revision"] = after.Revision,
            ["after"] = new JObject {
                ["key"] = wire.Key,
                ["source"] = wire.Source,
                ["fence"] = new JObject {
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
            : run with { EvidenceJson = ToJsonObject(after).ToString(Formatting.None) };
}
