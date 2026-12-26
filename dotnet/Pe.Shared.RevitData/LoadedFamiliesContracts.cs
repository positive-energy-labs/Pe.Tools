using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Pe.Shared.StorageRuntime.Capabilities;

namespace Pe.Shared.RevitData;

[JsonConverter(typeof(StringEnumConverter))]
public enum LoadedFamilyPlacementScope {
    AllLoaded,
    PlacedOnly,
    UnplacedOnly
}

[JsonConverter(typeof(StringEnumConverter))]
public enum FormulaState {
    None,
    Present,
    NotApplicable,
    Unknown
}

[JsonConverter(typeof(StringEnumConverter))]
public enum LoadedFamilyParameterKind {
    Unknown,
    FamilyParameter,
    SharedParameter,
    ProjectParameter,
    ProjectSharedParameter
}

[JsonConverter(typeof(StringEnumConverter))]
public enum LoadedFamilyParameterPresence {
    Unresolved,
    Family,
    FamilyAndProjectBinding,
    ProjectBindingOnly
}

[JsonConverter(typeof(StringEnumConverter))]
public enum ExcludedParameterReason {
    UnresolvedClassification,
    ProjectObservedBuiltIn
}

public record LoadedFamiliesCatalogRequest(
    LoadedFamiliesFilter? Filter,
    RevitDataProjectionRequest? Projection = null,
    RevitDataOutputBudget? Budget = null
);

public record LoadedFamiliesMatrixRequest(
    LoadedFamiliesFilter? Filter,
    RevitDataOutputBudget? Budget = null,
    bool IncludeTempPlacement = true,
    LoadedFamiliesReadPhase Phase = LoadedFamiliesReadPhase.Matrix,
    long? FamilyId = null,
    IReadOnlyList<Families.AuthoredFamilySnapshot>? Snapshots = null,
    DocumentBasisRef? Since = null
);

[JsonConverter(typeof(StringEnumConverter))]
public enum LoadedFamiliesReadPhase { Matrix, Prepare, Extract, Check }

[Description("What the edits in Span mean for a prior Families reading.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum FamiliesRelevanceVerdict {
    Unaffected,
    Counts,
    Authored,
    Unknown
}

[Description("A Check answer. FamilyIds names the changed families for Authored; Reason explains Unknown.")]
public record LoadedFamiliesRelevance(
    FamiliesRelevanceVerdict Verdict,
    IReadOnlyList<long> FamilyIds,
    DocumentChangeSpan Span,
    string? Reason = null
);

[Description(
    "Worker input inventory. Version fingerprints the selected saved family and type revisions, excluding project-only state.\n" +
    "            CopyPath is set only when the saved file is exactly this document; otherwise CopyRefusal says why the read stays in this instance.")]
public record LoadedFamiliesReadSource(
    List<LoadedFamilyCatalogEntry> Families,
    string RevitVersion,
    string Version,
    string? CopyPath,
    string? CopyRefusal
);

public record LoadedFamiliesFilter {
    [Description("Exact family names to include; empty means all families.")]
    [FieldOptions(ValueDomainKeys.FamilyNames)]
    public List<string> FamilyNames { get; init; } = [];

    [Description("Case-insensitive substring match against family names.")]
    [FieldOptions(ValueDomainKeys.FamilyNames)]
    public string? FamilyNameContains { get; init; }

    [Description("Exact category names to include; empty means all categories.")]
    [FieldOptions(ValueDomainKeys.CategoryNames)]
    public List<string> CategoryNames { get; init; } = [];

    [Description("Case-insensitive substring match against category names.")]
    [FieldOptions(ValueDomainKeys.CategoryNames)]
    public string? CategoryNameContains { get; init; }

    [Description("Restrict to families with (or without) placed instances in the document.")]
    public LoadedFamilyPlacementScope PlacementScope { get; init; } = LoadedFamilyPlacementScope.AllLoaded;
}

public record LoadedFamilyTypeEntry(
    string TypeName,
    long TypeId,
    string TypeUniqueId = "",
    int PlacedInstanceCount = 0
);

public record LoadedFamilyCatalogEntry(
    long FamilyId,
    string FamilyUniqueId,
    string FamilyName,
    string? CategoryName,
    int TypeCount,
    int PlacedInstanceCount,
    List<LoadedFamilyTypeEntry> Types
);

public record LoadedFamiliesCatalogSummary(
    int TotalFamilies,
    int PlacedFamilies,
    int UnplacedFamilies,
    int TotalTypes,
    int TotalPlacedInstances,
    bool Truncated
);

public record LoadedFamiliesCatalogData(
    LoadedFamiliesCatalogSummary Summary,
    List<LoadedFamilyCatalogEntry> Families,
    List<RevitDataIssue> Issues,
    RevitDataResultPage? Page = null
);

public record LoadedFamiliesMatrixData(
    List<Families.FamilySnapshotRecord> Families,
    List<RevitDataIssue> Issues,
    RevitDataResultPage? Page = null,
    LoadedFamiliesReadSource? Source = null,
    double? ElapsedMs = null,
    bool? CacheHit = null,
    LoadedFamiliesRelevance? Relevance = null,
    List<Families.AuthoredFamilySnapshot>? AuthoredSnapshots = null
);
