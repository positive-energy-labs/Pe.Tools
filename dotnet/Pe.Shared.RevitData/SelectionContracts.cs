using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

public record ElementContextQueryRequest(
    ElementContextQuery? Query = null
);

public record ElementContextQuery(
    ElementContextQueryKind Kind = ElementContextQueryKind.CurrentSelection,
    List<long>? ElementIds = null,
    List<string>? ElementUniqueIds = null,
    RequestedParameterQuery? ParameterQuery = null
);

[JsonConverter(typeof(StringEnumConverter))]
public enum ElementContextQueryKind {
    CurrentSelection,
    ElementReferences
}

public record ElementContextSystemRef(
    long SystemId,
    string SystemUniqueId,
    string SystemKind,
    string? Name,
    string? CircuitNumber,
    string? PanelName,
    string? LoadName
);

public record ElementContextElementRef(
    long ElementId,
    string ElementUniqueId,
    string ClassName,
    string? CategoryName,
    string Name,
    string? FamilyName,
    string? TypeName,
    string? Mark
);

public record ElementContextConnectorSummary(
    int ConnectorCount,
    int ElectricalConnectorCount
);

public record ElementContextCircuitData(
    long CircuitId,
    string CircuitUniqueId,
    string CircuitNumber,
    string? LoadName,
    string? PanelName,
    string? Voltage,
    string? ApparentLoad,
    string? ApparentCurrent,
    string? Rating,
    string? Frame,
    List<ElementContextElementRef> ConnectedElements
);

public record ElementContextPanelData(
    long PanelId,
    string PanelUniqueId,
    string PanelName,
    string? FamilyName,
    string? TypeName,
    string? DistributionSystem,
    int AssignedCircuitCount
);

public record ElementContextWireData(
    long WireId,
    string WireUniqueId,
    string? WireTypeName,
    string WiringType,
    int HotConductorNum,
    int NeutralConductorNum,
    int GroundConductorNum,
    List<ElementContextSystemRef> Systems,
    List<ElementContextElementRef> ConnectedOwners
);

public record ElementContextElectricalData(
    ElectricalInsightRole Role,
    List<ElementContextSystemRef> Systems,
    ElementContextSystemRef? PrimarySystem,
    ElementContextElementRef? BaseEquipment
);

public record ElementContextPanelScheduleData(
    long ScheduleId,
    string ScheduleUniqueId,
    string ScheduleName,
    string? PanelName,
    string? TemplateName
);

public record ElementContextLoadClassificationData(
    long ClassificationId,
    string ClassificationUniqueId,
    string Name,
    string? Abbreviation,
    string? DemandFactorName
);

public record ElementContextEntry(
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
    List<RequestedElementParameterValue>? RequestedParameters,
    string? LevelName,
    ElementContextElectricalData? Electrical,
    ElementContextConnectorSummary? Connectors,
    ElementContextCircuitData? Circuit,
    ElementContextPanelData? PanelContext,
    ElementContextWireData? Wire,
    ElementContextPanelScheduleData? PanelSchedule,
    ElementContextLoadClassificationData? LoadClassification
);

public record ElementContextQueryData(
    string DocumentTitle,
    bool IsFamilyDocument,
    ElementContextQueryKind QueryKind,
    int RequestedElementCount,
    int ResolvedElementCount,
    List<ElementContextEntry> Entries,
    List<RevitDataIssue> Issues
);

[Description("Request for revit.context.show-elements: select elements and show them, for the person at the window.")]
public record RevitShowElementsRequest(
    [property: Description("Element ids to select, from any handle-returning op.")]
    List<long> ElementIds,
    [property: Description("Graphical view to activate and zoom instead of boxing the {3D} view; edits nothing.")]
    long? ViewId = null,
    [property: Description("Select and nothing else: the view, its zoom and its section box stay as they are.")]
    bool SelectOnly = false,
    [property: Description(
        "Expected identities paired with local IDs. A mismatch refuses that ID; never resolve the UniqueId as another target. Omitted identities " +
        "are ID-only within the exact open document lifetime.")]
    Dictionary<long, string>? ExpectedUniqueIds = null
);

public record RevitShowElementsIssue(long ElementId, string Code, string Message);

[Description("What revit.context.show-elements selected, what it could not find, and the view it zoomed.")]
public record RevitShowElementsData(
    [property: Description("Ids now selected.")]
    List<long> Shown,
    [property: Description("Requested ids with no element in this document.")]
    List<long> Missing,
    [property: Description("The view that now shows them.")]
    long ViewId,
    [property: Description("That view's name.")]
    string ViewName,
    [property: Description("One line on what happened.")]
    string Note,
    [property: Description("Targets with model geometry included in the committed 3D section box. This does not guarantee visibility.")]
    List<long> Boxed,
    [property: Description("Boxed targets absent from that view's visible-element collection.")]
    List<long> HiddenElementIds,
    [property: Description("Targets whose supplied expected UniqueId matched the local ID. ID-only targets never appear here.")]
    List<long> IdentityVerified,
    [property: Description("Per-target refusals and partial failures.")]
    List<RevitShowElementsIssue> Issues,
    Lens Lens,
    IReadOnlyList<Hidden> Hidden
);

[Description("Request for revit.context.lens: box a 3D view around elements so a window or a capture can look at them.")]
public record RevitLensRequest(
    [property: Description("Model element ids to box, from any handle-returning op.")]
    List<long> ElementIds,
    [property: Description("The 3D view's name; made when missing, refreshed when present. Default \"Pe lens\".")]
    string? Name = null,
    [property: Description("Room around the elements' union box, in feet. Default 4.")]
    double? PaddingFeet = null
);

[Description("What revit.context.lens made or refreshed.")]
public record RevitLensData(
    [property: Description("The lens view's id, for revit.context.show-elements or revit.context.view-image.")]
    long? ViewId,
    [property: Description("That view's name.")]
    string? ViewName,
    [property: Description("True when the view was made by this call; false when an existing one was refreshed.")]
    bool Created,
    [property: Description("How many of the elements had geometry and sit inside the box.")]
    int Boxed,
    [property: Description("One line on what happened.")]
    string Note,
    Lens? Lens,
    IReadOnlyList<Hidden> Hidden
) {
    [Description("No lens was made because none of the requested elements has model bounds.")]
    public bool Refused { get; init; }
    public IReadOnlyList<RevitViewImageNotDrawn> NotDrawn { get; init; } = [];
}
