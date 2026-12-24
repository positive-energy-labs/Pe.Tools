using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[Description("One model state. Basis names it within one opening; VersionGuid and SaveNumber name the last saved or synchronized state and survive reopening.")]
public sealed record ModelStateRef(DocumentBasisRef Basis, Guid VersionGuid, int SaveNumber);

[Description("An element by UniqueId. Id is the numeric id, for lookup in this opening only. UniqueId is null when it could not be read: the element is stated as unknown, never dropped.")]
public sealed record WriteElement(long Id, string? UniqueId);

[Description("What became of a failure Revit posted while the transaction committed. Dismissed: a warning, deleted. Resolved: fixed with the failure's Resolution. Rejected: the transaction rolled back.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum WriteFailureFate {
    Dismissed,
    Resolved,
    Rejected
}

[Description("One failure in Revit's words. Definition is the Revit failure definition GUID. Severity is Revit's FailureSeverity: Warning, Error or DocumentCorruption. Resolution is Revit's FailureResolutionType, the fix that was applied, and is null unless Fate is Resolved.")]
public sealed record WriteFailure(Guid Definition, string Severity, string Message, IReadOnlyList<WriteElement> Elements, WriteFailureFate Fate, string? Resolution);

[Description("An element another user holds, by that user's name.")]
public sealed record WriteHold(long Id, string UniqueId, string User);

[Description("What one transaction did. Status is Revit's TransactionStatus. Failures is every failure posted, once per time Revit posted it. HeldBy and NewlyBorrowed are read after the transaction ended, over the declared writes and the elements the failures named, and claim nothing about any other element. NewlyBorrowed is the UniqueIds of declared writes this user holds now and did not hold when the transaction started: empty when that was checked and nothing was borrowed, null when ownership was not checked because no writes were declared or the read failed.")]
public sealed record WriteOutcome(bool Committed, string Status, IReadOnlyList<WriteFailure> Failures, IReadOnlyList<WriteHold> HeldBy, IReadOnlyList<string>? NewlyBorrowed);

[Description("The local record of one write: the model state before and after, what Revit did with it, and every element it added, modified or deleted.")]
public sealed record WriteReceipt(ModelStateRef Before, ModelStateRef After, WriteOutcome Outcome, IReadOnlyList<WriteElement> Added, IReadOnlyList<WriteElement> Modified, IReadOnlyList<WriteElement> Deleted);
