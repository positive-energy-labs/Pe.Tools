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
    // Temp placement supplies live instance values, regen-dependent values, and schedule membership for
    // unplaced types, at the cost of a rollback transaction on the document. Disable for a read-only pass.
    bool IncludeTempPlacement = true,
    // Progressive-read steps the host drives (Prepare, then Extract per FamilyId, then Matrix over the
    // supplied AuthoredFamilySnapshot records). A direct caller omits all three and gets the whole matrix.
    // Check answers what the edits since the Since basis mean for family data, without reading any family.
    // Type-enforced split: Snapshots accepts authored snapshots only, never Matrix output FamilySnapshotRecords.
    LoadedFamiliesReadPhase Phase = LoadedFamiliesReadPhase.Matrix,
    long? FamilyId = null,
    IReadOnlyList<Families.AuthoredFamilySnapshot>? Snapshots = null,
    DocumentBasisRef? Since = null
);

[JsonConverter(typeof(StringEnumConverter))]
public enum LoadedFamiliesReadPhase { Matrix, Prepare, Extract, Check }

/// <summary>What the edits in <see cref="LoadedFamiliesRelevance.Span" /> mean for a prior Families reading.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum FamiliesRelevanceVerdict {
    /// <summary>No authored family and no project value changed: the prior reading still holds.</summary>
    Unaffected,
    /// <summary>Authored families are unchanged; placed counts or project values must be collected again.</summary>
    Counts,
    /// <summary>The listed families' authored content changed.</summary>
    Authored,
    /// <summary>The edits cannot be classified. Read everything again.</summary>
    Unknown
}

/// <summary>A Check answer. FamilyIds names the changed families for Authored; Reason explains Unknown.</summary>
public record LoadedFamiliesRelevance(
    FamiliesRelevanceVerdict Verdict,
    IReadOnlyList<long> FamilyIds,
    DocumentChangeSpan Span,
    string? Reason = null
);

/// <summary>Worker input inventory. Version fingerprints the selected saved family and type revisions, excluding project-only state.
/// CopyPath is set only when the saved file is exactly this document; otherwise CopyRefusal says why the read stays in this instance.</summary>
public record LoadedFamiliesReadSource(
    List<LoadedFamilyCatalogEntry> Families,
    string RevitVersion,
    string Version,
    string? CopyPath,
    string? CopyRefusal
);

public record LoadedFamiliesFilter {
    /// <summary>Exact family names to include; empty means all families.</summary>
    [FieldOptions(ValueDomainKeys.FamilyNames)]
    public List<string> FamilyNames { get; init; } = [];

    /// <summary>Case-insensitive substring match against family names.</summary>
    [FieldOptions(ValueDomainKeys.FamilyNames)]
    public string? FamilyNameContains { get; init; }

    /// <summary>Exact category names to include; empty means all categories.</summary>
    [FieldOptions(ValueDomainKeys.CategoryNames)]
    public List<string> CategoryNames { get; init; } = [];

    /// <summary>Case-insensitive substring match against category names.</summary>
    [FieldOptions(ValueDomainKeys.CategoryNames)]
    public string? CategoryNameContains { get; init; }

    /// <summary>Restrict to families with (or without) placed instances in the document.</summary>
    public LoadedFamilyPlacementScope PlacementScope { get; init; } = LoadedFamilyPlacementScope.AllLoaded;
}

public record LoadedFamilyTypeEntry(
    string TypeName,
    long TypeId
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

// The matrix speaks the canonical family record language (FamilySnapshotContracts): one parameter list
// where excluded entries carry ExcludedReason, `scope` replaces the old `presence`, and per-type values
// live in ValuesPerType. Families holds project-enriched Matrix output (FamilySnapshotRecord); Prepare and
// Extract populate AuthoredSnapshots (AuthoredFamilySnapshot) and leave Families empty.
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
