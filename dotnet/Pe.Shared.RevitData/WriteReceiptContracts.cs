using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[Description("One model state. Basis names it within one opening; VersionGuid and SaveNumber name the last saved or synchronized state and survive reopening.")]
public sealed record ModelStateRef(DocumentBasisRef Basis, Guid VersionGuid, int SaveNumber);

[Description("Elements named by UniqueId. Unknown holds the numeric ids the change feed could not resolve to a UniqueId: stated, never dropped, and meaningless after this opening.")]
public sealed record WriteElements(IReadOnlyList<string> UniqueIds, IReadOnlyList<long> Unknown);

[Description("What became of a failure Revit raised inside a write.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum WriteFailureOutcome {
    RolledBack,
    Dismissed,
    Committed,
    Unknown
}

[Description("One failure in Revit's words. DefinitionId is the Revit failure definition GUID. Severity is Warning, Error or DocumentCorruption.")]
public sealed record WriteFailure(string DefinitionId, string Severity, string Message, WriteElements Elements, WriteFailureOutcome Outcome);

[Description("What one transaction did. Status is Revit's TransactionStatus. HeldBy names the user holding a refused element. NewlyBorrowed lists the UniqueIds this user holds now and did not before.")]
public sealed record WriteOutcome(bool Committed, string Status, IReadOnlyList<WriteFailure> Failures, string? HeldBy, IReadOnlyList<string> NewlyBorrowed);

[Description("The local record of one write: the model state before and after, what Revit did with it, and every element it added, modified or deleted.")]
public sealed record WriteReceipt(ModelStateRef Before, ModelStateRef After, WriteOutcome Outcome, WriteElements Added, WriteElements Modified, WriteElements Deleted);
