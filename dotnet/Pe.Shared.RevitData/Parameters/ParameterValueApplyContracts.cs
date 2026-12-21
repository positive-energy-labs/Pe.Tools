using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description(
    "Bounded project-document parameter mutation contracts. A wet edit names its exact target (element id +\n" +
    "parameter id) and carries the ParameterTarget evidence it was reviewed against; a stale or\n" +
    "missing Expected refuses. A dry run is the evidence read: it returns Current per edit, and is the only place\n" +
    "ParameterName resolves (discovery for callers that do not yet know the parameter id).\n            ")]
public sealed record ParameterValueApplyRequest(
    IReadOnlyList<ParameterValueEdit> Edits,
    bool DryRun = false,
    string? TransactionName = null
);

public sealed record ParameterValueEdit(
    long ElementId,
    long? ParameterId = null,
    string? ParameterName = null,
    string? Value = null,
    string? Unit = null,
    bool RawInternal = false,
    ParameterTarget? Expected = null,
    string? UniqueId = null
);

public sealed record ParameterValueApplyData(
    int Applied,
    bool DryRun,
    IReadOnlyList<ParameterValueEditResult> Results
);

public sealed record ParameterValueEditResult(
    int Index,
    bool Ok,
    string? Error = null,
    string? ParsedRaw = null,
    string? ParsedDisplay = null,
    ParameterTarget? Current = null,
    EditRefusalCode? Code = null,
    EditRefusalCode? CauseCode = null
);
