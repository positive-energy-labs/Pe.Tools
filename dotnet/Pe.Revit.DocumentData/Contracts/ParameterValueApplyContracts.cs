using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description(
    "Bounded project-document parameter mutation contracts. A wet edit names its exact target (element id +\n" +
    "parameter id) and carries the ParameterTarget evidence it was reviewed against; a stale or\n" +
    "missing Expected refuses. A dry run is the evidence read: it returns Current per edit, and is the only place\n" +
    "ParameterName resolves (discovery for callers that do not yet know the parameter id): on the element, then on\n" +
    "its type. Clear asks for a blank value; an empty Value never clears a number.\n            ")]
public sealed record ParameterValueApplyRequest(
    IReadOnlyList<ParameterValueEdit> Edits,
    bool DryRun = false,
    string? TransactionName = null,
    string? ExpectedDocumentKey = null,
    bool Atomic = false
);

public sealed record ParameterValueEdit(
    long ElementId,
    long? ParameterId = null,
    string? ParameterName = null,
    string? Value = null,
    string? Unit = null,
    bool RawInternal = false,
    ParameterTarget? Expected = null,
    string? UniqueId = null,
    bool Clear = false
);

public sealed record ParameterValueApplyData(
    int Applied,
    bool DryRun,
    IReadOnlyList<ParameterValueEditResult> Results,
    [property: Description("Dry run only: each type an edit targets, once, with the placed units a write to it changes.")]
    IReadOnlyList<ParameterTypeReach>? Types = null,
    string? DocumentKey = null
);

public sealed record ParameterTypeReach(
    string UniqueId,
    string Name,
    [property: Description("Null when the units could not be counted; Uncounted says why.")]
    IReadOnlyList<string>? PlacedUniqueIds,
    string? Uncounted = null,
    [property: Description("Zero means no placed units. Null means the count is unknown, with the reason in Uncounted.")]
    int? AffectedCount = null
);

public sealed record ParameterValueEditResult(
    int Index,
    bool Ok,
    string? Error = null,
    string? ParsedRaw = null,
    string? ParsedDisplay = null,
    [property: Description("The parameter before the write.")]
    ParameterTarget? Current = null,
    EditRefusalCode? Code = null,
    EditRefusalCode? CauseCode = null,
    [property: Description("What Revit holds after the commit. Null on a dry run, a refused edit, or a written value that could not be read back.")]
    ParameterTarget? Kept = null,
    [property: Description("Whether the value in Current can be written again later. False when it is blank and Revit cannot clear the parameter.")]
    bool? CanPutBack = null
);
