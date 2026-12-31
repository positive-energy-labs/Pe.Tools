using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[JsonConverter(typeof(StringEnumConverter))]
public enum ElectricalInsightRole {
    Panel,
    DownstreamPanel,
    LoadFamilyInstance,
    ProxyFixture,
    InlineElectricalEquipment,
    Circuit,
    Wire,
    LoadClassification,
    Element
}

public record ElectricalCircuitsCatalogRequest(
    ElectricalCircuitFilter? Filter,
    ElectricalCircuitsCatalogOptions? Options = null
);

public record ElectricalCircuitFilter {
    public List<string> PanelNames { get; init; } = [];
    public List<string> CircuitNumbers { get; init; } = [];
    public List<string> LoadNames { get; init; } = [];
}

public record ElectricalCircuitsCatalogOptions(
    RequestedParameterQuery? ParameterQuery = null,
    bool IncludeNearbyProxyContext = false,
    double NearbyRadiusFeet = 8.0,
    int MaxNearbyCandidatesPerElement = 4,
    int MaxNearbyCandidatesPerCircuit = 8
);

public record ElectricalCatalogFilterReport(
    List<string> AppliedPanelNames,
    List<string> AppliedCircuitNumbers,
    List<string> AppliedLoadNames,
    List<string> AppliedMarks,
    List<string> IgnoredBlankFilterValues,
    int CandidateCountBeforeFilter,
    int MatchedCount
);

public record ElectricalCircuitConnectedElementEntry(
    long ElementId,
    string ElementUniqueId,
    string ClassName,
    string? CategoryName,
    string Name,
    string? FamilyName,
    string? TypeName,
    string? Mark,
    string? EffectiveIdentity,
    ElementIdentitySource EffectiveIdentitySource,
    ElectricalInsightRole Role,
    bool HasElectricalConnector,
    int ElectricalSystemCount,
    List<RequestedElementParameterValue>? RequestedParameters
);

[JsonConverter(typeof(StringEnumConverter))]
public enum ElectricalNearbyProxyCandidateMatchReason {
    NearbyIdentityCandidate,
    RequestedParameterIdentityMatch,
    MarkIdentityMatch
}

public record ElectricalNearbyProxyCandidateEntry(
    long ElementId,
    string ElementUniqueId,
    string ClassName,
    string? CategoryName,
    string Name,
    string? FamilyName,
    string? TypeName,
    string? Mark,
    string? EffectiveIdentity,
    ElementIdentitySource EffectiveIdentitySource,
    ElectricalInsightRole Role,
    double DistanceFeet,
    ElectricalNearbyProxyCandidateMatchReason MatchReason,
    List<RequestedElementParameterValue>? RequestedParameters
);

public record ElectricalCircuitWireEntry(
    long WireId,
    string WireUniqueId,
    string? WireTypeName,
    string WiringType,
    int HotConductorCount,
    int NeutralConductorCount,
    int GroundConductorCount
);

public record ElectricalCircuitCatalogEntry(
    long CircuitId,
    string CircuitUniqueId,
    string CircuitNumber,
    string? LoadName,
    long? PanelId,
    string? PanelUniqueId,
    string? PanelName,
    string? SlotIndex,
    string? Ways,
    int PolesNumber,
    string? Voltage,
    string? ApparentLoad,
    string? ApparentCurrent,
    string? TrueLoad,
    string? TrueCurrent,
    string? Rating,
    string? Frame,
    bool RatingOverride,
    string? RatingOverrideValueDisplay,
    string? WireSize,
    string? WireTypeName,
    bool IsEmpty,
    bool IsMultipleNetwork,
    bool HasCustomCircuitPath,
    bool HasPathOffset,
    bool HasProxyLikeConnectedElements,
    int ProxyLikeConnectedElementCount,
    bool ProxyInferenceRecommended,
    ElectricalInsightRole? PrimaryConnectedRole,
    List<ElectricalInsightRole> ConnectedRoles,
    List<ElectricalCircuitConnectedElementEntry> ConnectedElements,
    List<ElectricalCircuitWireEntry> Wires,
    List<ElectricalNearbyProxyCandidateEntry>? NearbyProxyCandidates
);

public record ElectricalCircuitsCatalogData(
    List<ElectricalCircuitCatalogEntry> Entries,
    List<RevitDataIssue> Issues,
    ElectricalCatalogFilterReport? FilterReport = null
);
