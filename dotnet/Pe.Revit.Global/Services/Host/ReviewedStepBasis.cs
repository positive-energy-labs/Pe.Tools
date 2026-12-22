using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Global.Services.Host;

internal sealed record ReviewedStepBasis(string DocumentKey, long? Revision, DocumentBasisRef After) : IObserved {
    internal static OpRun Attach(OpRun run, DocumentBasis? after) =>
        after is null || run.EvidenceJson is not null
            ? run
            : run with {
                EvidenceJson = JsonConvert.SerializeObject(
                    new ReviewedStepBasis(after.Key.Value, after.Revision, after.ToWire()), SdkOperations.Json)
            };
}
