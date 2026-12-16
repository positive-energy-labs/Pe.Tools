using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     The basis a reviewed step left behind, read in the API turn the step finished in. The host chains the next
///     step of the same command on <see cref="After" />, so a command's own earlier write never reads as a foreign
///     edit, and any edit after it still does.
/// </summary>
internal sealed record ReviewedStepBasis(string DocumentKey, long? Revision, DocumentBasisRef After) : IObserved {
    /// <summary>
    ///     A reviewed step whose response carries no evidence of its own reports the basis it left. A step that did
    ///     not finish in its API turn reports none, so the next step is checked against the sealed review.
    /// </summary>
    internal static OpRun Attach(OpRun run, DocumentBasis? after) =>
        after is null || run.EvidenceJson is not null
            ? run
            : run with {
                EvidenceJson = JsonConvert.SerializeObject(
                    new ReviewedStepBasis(after.Key.Value, after.Revision, after.ToWire()), SdkOperations.Json)
            };
}
