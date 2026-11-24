using Pe.Shared.RevitData;

namespace Pe.Shared.HostContracts.Operations;

public sealed record FamilyCaptureRequest;

public sealed record FamilyCaptureData(
    string ObservedAt,
    string FamilyName,
    string ModelJson,
    int UnmodeledCount,
    IReadOnlyDictionary<string, string> Coverage,
    IReadOnlyList<RevitDataIssue> Issues,
    /// <summary>
    ///     Measured evidence beside the spec, by parameter name: that the parameter measures something,
    ///     and the unit THIS family document renders it in (an open .rfa has its own project units). It
    ///     is deliberately not in <see cref="ModelJson" />: family.json is an authored, portable document
    ///     and an observation of one document's display settings is not part of what it authors.
    /// </summary>
    IReadOnlyDictionary<string, MeasuredDisplayUnit> ParameterUnits
);

/// <summary>
///     Build a new family from a family model spec file on its header's template. There is no output path:
///     every build lands in a fresh run folder beside its receipt (user verdict, 2026-09-17), so nothing overwrites.
/// </summary>
public sealed record FamilyBuildRequest(
    /// <summary>Absolute path of the family spec JSON file (a `FamilyFoundry/models` settings document).</summary>
    string SpecPath,

    /// <summary>Folder holding the nested families the spec names, each a sibling `.json` spec or `.rfa`. Defaults to the spec's own folder.</summary>
    string? ModelDirectory = null
);

public sealed record FamilyBuildData(
    Reading Reading,
    string FamilyName,

    /// <summary>The built `.rfa`, inside this build's run folder.</summary>
    string OutputPath,
    string TemplatePath,
    bool Converged,
    int ResidueCount,

    /// <summary>`null` when the family was built but its run output could not be saved; `outputError` names why.</summary>
    string? ReceiptPath,
    string? OutputError = null
);
