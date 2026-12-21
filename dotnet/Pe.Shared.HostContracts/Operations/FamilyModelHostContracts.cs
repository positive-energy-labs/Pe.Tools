using System.ComponentModel;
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
    IReadOnlyDictionary<string, MeasuredDisplayUnit> ParameterUnits
);

[Description(
    "Build a new family from a family model spec file on its header's template. There is no output path:\n" +
    "every build lands in a fresh run folder beside its receipt (user verdict, 2026-09-17), so nothing overwrites.\n            ")]
public sealed record FamilyBuildRequest(
    string SpecPath,

    string? ModelDirectory = null
);

public sealed record FamilyBuildData(
    Reading Reading,
    string FamilyName,

    string OutputPath,
    string TemplatePath,
    bool Converged,
    int ResidueCount,

    string? ReceiptPath,
    string? OutputError = null
);
