using System.ComponentModel;
using Pe.Shared.RevitData.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Ducts;


[Description("Where a value came from. The route prints it beside the value.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctProvenance {
    [EnumMember(Value = "geometry")] Geometry,
    [EnumMember(Value = "revit-reported")] RevitReported,
    [EnumMember(Value = "revit-default")] RevitDefault,
    [EnumMember(Value = "designer-stated")] DesignerStated,
    [EnumMember(Value = "derived")] Derived
}

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctNodeKind {
    [EnumMember(Value = "equipment")] Equipment,
    [EnumMember(Value = "terminal")] Terminal,
    [EnumMember(Value = "fitting")] Fitting,
    [EnumMember(Value = "accessory")] Accessory,
    [EnumMember(Value = "cap")] Cap
}

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctSegmentKind {
    [EnumMember(Value = "duct")] Duct,
    [EnumMember(Value = "flex")] Flex
}

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctShape {
    [EnumMember(Value = "round")] Round,
    [EnumMember(Value = "rectangular")] Rectangular,
    [EnumMember(Value = "oval")] Oval,
    [EnumMember(Value = "other")] Other
}

[Description(
    "Model health (ducts LEDGER 2026-10-29): what is true of the model whatever is calculated, keyed by element and\n" +
    "connector, never by group. Pricing findings (leg flow, shared leg, flow mismatch, not priced, implausible loss,\n" +
    "equipment pairing, velocity over) need a named fan and are the TypeScript sheet's.\n            ")]
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctIssueKind {
    [EnumMember(Value = "open-end")] OpenEnd,
    [EnumMember(Value = "inline")] Inline,
    [EnumMember(Value = "loop")] Loop,
    [EnumMember(Value = "stub")] Stub,
    [EnumMember(Value = "air-type-change")] AirTypeChange,
    [EnumMember(Value = "implausible-size")] ImplausibleSize,
    [EnumMember(Value = "default-flex-roughness")] DefaultFlexRoughness,
    [EnumMember(Value = "no-component-drop")] NoComponentDrop,
    [EnumMember(Value = "no-terminal-flow")] NoTerminalFlow,
    [EnumMember(Value = "high-velocity")] HighVelocity
}

[Description(
    "Optional: which parameters carry the designer-stated values and the equipment label (absent reads the defaults).")]
public sealed record DuctSnapshotRequest(
    DuctParameterSlotOverrides? Slots = null,
    DuctSnapshotSelector? Selector = null);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctSelectorKind {
    [EnumMember(Value = "document")] Document,
    [EnumMember(Value = "ids")] Ids,
    [EnumMember(Value = "from")] From,
    [EnumMember(Value = "roster")] Roster,
    [EnumMember(Value = "systems")] Systems
}

[Description(
    "Which elements the snapshot reads. Kind `document` is the default and the shape every existing caller gets. Kind\n" +
    "`ids` reads Ids. Kind `from` walks Revit connectors outward from UnitId's HVAC ports (PortIndex names one\n" +
    "connector id; absent walks every port) through ducts, flex, fittings, accessories and equipment (equipment is a\n" +
    "leg, never a cut: the roster decides stops later), stopping at an air terminal, an open end, or MaxHops elements\n" +
    "deep (default 2000). At every open end a box CandidateBoxIn inches on a side (default 36) around the connector is\n" +
    "searched for MEP elements, which join the output marked `open-end-candidate` so a join can be inferred. Every kind\n" +
    "reports model health (Issues) under CandidateBoxIn (DuctHealthTolerances). Kind\n" +
    "`systems` reads SystemIds (MechanicalSystem ids): each system's DuctNetwork, Elements and base equipment, grown\n" +
    "along connectors to whole groups (a group is a connected component, so one the systems touch is never cut), and\n" +
    "answers in the `document` shape with Systems holding only the named systems.\n            ")]
public sealed record DuctSnapshotSelector(
    DuctSelectorKind Kind = DuctSelectorKind.Document,
    IReadOnlyList<long>? Ids = null,
    long? UnitId = null,
    int? PortIndex = null,
    int? MaxHops = null,
    double? CandidateBoxIn = null,
    IReadOnlyList<long>? SystemIds = null);

public static class DuctWalkReason {
    public const string Walked = "walked";
    public const string OpenEndCandidate = "open-end-candidate";
}

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctUncoveredPeerReason {
    [EnumMember(Value = "read-failed")] ReadFailed,
    [EnumMember(Value = "unresolved")] Unresolved,
    [EnumMember(Value = "excluded")] Excluded
}

[Description("One connector (or system seed when Connector == -1) whose physical peer could not be walked into coverage.")]
public sealed record DuctUncoveredPeer(DuctRef Ref, DuctUncoveredPeerReason Reason);

[Description(
    "The `from` walk's summary. Hops is the deepest element depth reached from the start; ElementsReached counts walked\n" +
    "elements (the start included, candidates excluded); Truncated is true when MaxHops cut the walk or an open end's\n" +
    "box held more than the candidate cap and was counted, not listed, or a peer read failed.\n" +
    "UncoveredPeers names every connector whose physical peer could not be walked (read-failed, unresolved, or excluded), never an open end.\n            ")]
public sealed record DuctWalk(
    long StartId,
    int Hops,
    int ElementsReached,
    int OpenEnds,
    IReadOnlyList<DuctOpenEnd> Candidates,
    bool Truncated,
    long ElapsedMs,
    IReadOnlyList<DuctUncoveredPeer> UncoveredPeers);

[Description("Completeness of physical growth for a systems selector; failed, unresolved, or excluded peers are not open ends.")]
public sealed record DuctReach(IReadOnlyList<DuctUncoveredPeer> UncoveredPeers) {
    public bool Complete => this.UncoveredPeers.Count == 0;
}

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctParameterOwnerKind {
    [EnumMember(Value = "instance")] Instance,
    [EnumMember(Value = "type")] Type
}
public sealed record DuctParameterOwner(DuctParameterOwnerKind Kind, long Id);
public sealed record DuctParameterMember(long ElementId, string UniqueId);
[Description("Document-wide membership, including off-walk instances. Basis is the snapshot Document.ReadAt in round-trip format.")]
public sealed record DuctFanParameterCohort(string Parameter, DuctParameterOwner Owner, IReadOnlyList<DuctParameterMember> Members, string Basis, bool Complete);

[Description(
    "Whether Pe can write a fan's required static pressure to the parameter Slots.RequiredEsp names. Present: it can.\n" +
    "Missing: neither the instance nor its type has the parameter. WrongKind: it is not an HVAC pressure. ReadOnly: a\n" +
    "formula or Revit drives it. SharedType: it is writable but on a type that holds more than one unit, so a write must\n" +
    "give every unit the same value. Unset: no parameter is named, so Pe leaves the pressure out of a write.\n            ")]
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctWriteTargetState {
    [EnumMember(Value = "present")] Present,
    [EnumMember(Value = "missing")] Missing,
    [EnumMember(Value = "wrong-kind")] WrongKind,
    [EnumMember(Value = "read-only")] ReadOnly,
    [EnumMember(Value = "shared-type")] SharedType,
    [EnumMember(Value = "unset")] Unset
}
public sealed record DuctWriteTarget(long ElementId, DuctWriteTargetState State);

[Description("One open end the walk stopped at and what the candidate box around it held (CandidateCount first, cheap; CandidateIds only under the cap).")]
public sealed record DuctOpenEnd(long ElementId, int Connector, double[] Point, int CandidateCount, IReadOnlyList<long> CandidateIds);

[Description(
    "Parameter names the census reads, instance first and then type. RequiredEsp (in-wg) and FanFlow (CFM) on HVAC\n" +
    "equipment, ComponentDrop (in-wg) on accessories, TerminalDrop (in-wg) and TerminalFlow (CFM) on terminals,\n" +
    "FittingCoefficient (a number) on fittings: the family's own loss coefficient, which the Pe loss server reads\n" +
    "live (the configurable door, kaitpw 2026-10-08). Label is the instance parameter whose value names an element for\n" +
    "people. Equipment without one is named by Mark.\n            ")]
public sealed record DuctParameterSlotOverrides(
    string? RequiredEsp = null,
    string? RatedEsp = null,
    string? FanFlow = null,
    string? ComponentDrop = null,
    string? TerminalDrop = null,
    string? FittingCoefficient = null,
    string? TerminalFlow = null,
    string? Label = null) {
    private static readonly DuctParameterSlots Defaults = new(
        "PE_M_Fan_ExternalStaticPressure", null, "PE_M_Fan_AirFlowDesign", "Pressure Drop",
        "PE_M_Grd_ExternalStaticPressure", DuctParameterSlots.DefaultFittingCoefficient, "PE_M_Grd_AirFlow",
        "PE_G___TagInstance");

    public DuctParameterSlots Resolve() {
        var required = this.RequiredEsp ?? Defaults.RequiredEsp;
        required = string.IsNullOrWhiteSpace(required) ? null : required.Trim();
        var rated = this.RatedEsp;
        rated = string.IsNullOrWhiteSpace(rated) ? null : rated.Trim();
        if (required != null && string.Equals(required, rated, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("RequiredEsp and RatedEsp name the same parameter");
        return new(required, rated,
        Name(this.FanFlow, Defaults.FanFlow),
        Name(this.ComponentDrop, Defaults.ComponentDrop),
        Name(this.TerminalDrop, Defaults.TerminalDrop),
        Name(this.FittingCoefficient, Defaults.FittingCoefficient),
        Name(this.TerminalFlow, Defaults.TerminalFlow),
        Name(this.Label, Defaults.Label));
    }

    private static string Name(string? authored, string fallback) =>
        !string.IsNullOrWhiteSpace(authored) ? authored!.Trim() : fallback;
}

[Description("Complete parameter names after request override and C# default resolution.")]
public sealed record DuctParameterSlots(
    [property: JsonProperty(NullValueHandling = NullValueHandling.Include, DefaultValueHandling = DefaultValueHandling.Include)] string? RequiredEsp,
    string? RatedEsp,
    string FanFlow,
    string ComponentDrop,
    string TerminalDrop,
    string FittingCoefficient,
    string TerminalFlow,
    string Label) {
    public const string DefaultFittingCoefficient = "Pe_C";
}

[Description(
    "Store is Pe's `_PE_DuctLosses` provenance blob, absent when the model has none. StoreError is set instead when\n" +
    "the blob is unreadable and StoreReplacement identifies the bytes a later apply would preserve.\n" +
    "AirflowCandidates are the air flow parameters the terminals carry, the picker for the TerminalFlow slot;\n" +
    "FanFlowCandidates the same over HVAC equipment, the picker for the FanFlow slot (coverage per group the unit roots).\n" +
    "Evidence is the read's native evidence (DuctEvidence): a duct write sends it back, unchanged, as\npart of its expectation.\n            ")]
public sealed record DuctSnapshotData(
    DuctDocument Document,
    DuctCoordinateEncoding CoordinateEncoding,
    IReadOnlyList<DuctLevel> Levels,
    IReadOnlyList<DuctGroup> Groups,
    IReadOnlyList<DuctNode> Nodes,
    IReadOnlyList<DuctSegment> Segments,
    IReadOnlyList<DuctFlow> Flows,
    IReadOnlyList<DuctIssue> Issues,
    IReadOnlyList<DuctLayer> Layers,
    IReadOnlyList<DuctSystem> Systems,
    DuctParameterSlots Slots,
    DuctLossStore? Store = null,
    string? StoreError = null,
    DuctPhases? Phases = null,
    IReadOnlyList<DuctAirflowCandidate>? AirflowCandidates = null,
    IReadOnlyList<DuctAirflowCandidate>? FanFlowCandidates = null,
    DuctWalk? Walk = null,
    DuctHealthTolerances? Tolerances = null,
    DuctReach? Reach = null,
    IReadOnlyList<DuctFanParameterCohort>? ParameterCohorts = null,
    OwnerBlobReplacement? StoreReplacement = null,
    DuctEvidence? Evidence = null,
    IReadOnlyList<DuctWriteTarget>? RequiredEspTargets = null) {
    public DuctFanVocabulary Vocabulary => DuctFanVocabulary.All;
}

[Description(
    "The spatial search bounds Issues were measured under, the one home for open-end neighbourhoods.\n" +
    "CandidateBoxIn: an open end's neighbourhood, inches either way of its connector (a duct body counts when its\n" +
    "centerline comes within it plus half its largest side). Engineering join thresholds live in TypeScript.\n            ")]
public sealed record DuctHealthTolerances(double CandidateBoxIn);

[Description(
    "One parameter a terminal's design airflow could be read from (pressure-drop ledger, 2026-10-20: the airflow read\n" +
    "slot is a walk step). Slot is the parameter name, the TerminalFlow slot value that reads it; Where is instance or\n" +
    "type; Shared is true for a shared parameter. A terminal's built-in `Flow` (RBS_DUCT_FLOW_PARAM, the connector's\n" +
    "flow) is the instance candidate `Flow`. Have counts terminals with a nonzero value, Of every terminal; Groups the\n" +
    "same per group, for groups where any terminal has one.\n            ")]
public sealed record DuctAirflowCandidate(
    string Slot,
    string Where,
    bool Shared,
    int Have,
    int Of,
    IReadOnlyList<DuctGroupCoverage> Groups);

public sealed record DuctGroupCoverage(string GroupId, int Have, int Of);

[Description(
    "The document's phases, Document.Phases in order (earliest first), and Views: how many non-template plan and 3D\n" +
    "views show each phase (VIEW_PHASE) under each phase filter (VIEW_PHASE_FILTER), most first. A firm models what its\n" +
    "views show; an element in a phase no view shows is often forgotten (pressure-drop ledger, 2026-10-19).\n            ")]
public sealed record DuctPhases(IReadOnlyList<string> Order, IReadOnlyList<DuctPhaseViews> Views);

[Description("Count views show Phase (null when a view has none) under Filter (null when none).")]
public sealed record DuctPhaseViews(string? Phase, string? Filter, int Count);

[Description("Physical XYZ and segment LengthFt preserve native model-foot binary64 values; other facts retain their stated units/rounding.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctCoordinateEncoding {
    [EnumMember(Value = "native-double")] NativeDouble
}

[Description(
    "The document read, when, and how long the read took. NetworkBasedCalculations is DuctSettings' engine switch:\n" +
    "read only: the snapshot guards an access violation on it, and apply never sets it (pressure-drop ledger).\n            ")]
public sealed record DuctDocument(string Title, DateTimeOffset ReadAt, long ElapsedMs, bool NetworkBasedCalculations);

[Description(
    "One supply, return or exhaust MechanicalSystem as Revit reports it: the check beside Pe's own solve.\n" +
    "CriticalPath is GetCriticalPathSectionNumbers(); empty when Revit found none.\n            ")]
public sealed record DuctSystem(
    long Id,
    string Name,
    string Classification,
    bool? IsWellConnected,
    long? BaseEquipmentId,
    int? BaseEquipmentConnector,
    double? CriticalPathLossInWg,
    IReadOnlyList<int> CriticalPath,
    IReadOnlyList<DuctSection> Sections);

[Description("One MEPSection: Revit's run of elements carrying one flow.")]
public sealed record DuctSection(int Number, double? FlowCfm, double? TotalPressureLossInWg, IReadOnlyList<long> ElementIds);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctLossMethod {
    [EnumMember(Value = "not-defined")] NotDefined,
    [EnumMember(Value = "ashrae-table")] AshraeTable,
    [EnumMember(Value = "specific-coefficient")] SpecificCoefficient,
    [EnumMember(Value = "specific-loss")] SpecificLoss,
    [EnumMember(Value = "pe-server")] PeServer,
    [EnumMember(Value = "other")] Other
}

[Description(
    "A fitting's or accessory's loss state: the server in RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM and the string\n" +
    "fields of that server's entity on the instance, verbatim in Fields. Table, Coefficient and SpecificLossInWg are\n" +
    "read from them. RevitPressureDropInWg is the element's own RBS_DUCT_PRESSURE_DROP (RBS_PRESSURE_DROP is empty under a stored ASHRAE table).\n            ")]
public sealed record DuctLoss(
    DuctLossMethod Method,
    string? ServerId,
    string? Table,
    double? Coefficient,
    double? SpecificLossInWg,
    double? RevitPressureDropInWg,
    IReadOnlyDictionary<string, string> Fields);

[Description(
    "A terminal's drop. AssignedPressureDropInWg is the first HVAC connector's AssignedPressureDrop; ConnectorLossMethod\n" +
    "its AssignedDuctLossMethod (NotDefined, Coefficient, SpecificLoss). Writable is true only for SpecificLoss, and\n" +
    "is necessary, not sufficient: Revit refuses the connector setter on a family's Specific Loss connector too (W3), so\n" +
    "ducts.apply writes the instance parameter the family binds to it, named by the TerminalDrop slot.\n" +
    "CatalogDropInWg is the TerminalDrop slot, if one is named.\n            ")]
public sealed record DuctTerminalDrop(
    double? AssignedPressureDropInWg,
    string? ConnectorLossMethod,
    bool Writable,
    double? CatalogDropInWg);

[Description("A level; ElevationFt is Level.ProjectElevation (geometry frame), never Level.Elevation.")]
public sealed record DuctLevel(long Id, string Name, double ElevationFt);

[Description(
    "A connected duct network with equipment cut out: the unit a solver runs on. Id is \"g\" plus the smallest\n" +
    "element id in it, stable while that element exists. RootIds are the equipment it hangs off. IssueIds index the\n" +
    "health findings on its elements (issues are keyed by element, never by group).\n            ")]
public sealed record DuctGroup(
    string Id,
    IReadOnlyList<long> RootIds,
    IReadOnlyList<string> Classifications,
    IReadOnlyList<string> SystemNames,
    int TerminalCount,
    int ElementCount,
    int Loops,
    IReadOnlyList<string> IssueIds);

[Description("What a connector touches: an element id and that element's connector index.")]
public sealed record DuctRef(long ElementId, int Connector);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctPeerKind {
    [EnumMember(Value = "vacant")] Vacant,
    [EnumMember(Value = "element")] Element,
    [EnumMember(Value = "unresolved")] Unresolved,
    [EnumMember(Value = "excluded")] Excluded
}

[Description(
    "Single typed physical connection state for a connector. Only Kind == Vacant qualifies as an open end\n" +
    "or auto-join partner. Target is required for Element and Excluded, and forbidden for Vacant and Unresolved.\n            ")]
public sealed record DuctPeer {
    public DuctPeerKind Kind { get; }
    public DuctRef? Target { get; }

    [JsonConstructor]
    public DuctPeer(DuctPeerKind kind, DuctRef? target = null) {
        var needsTarget = kind is DuctPeerKind.Element or DuctPeerKind.Excluded;
        if (needsTarget && target is null)
            throw new ArgumentException($"DuctPeer kind '{kind}' requires a non-null Target.", nameof(target));
        if (!needsTarget && target is not null)
            throw new ArgumentException($"DuctPeer kind '{kind}' must not carry a Target.", nameof(target));
        Kind = kind;
        Target = target;
    }

    public static readonly DuctPeer Vacant = new(DuctPeerKind.Vacant);
    public static readonly DuctPeer Unresolved = new(DuctPeerKind.Unresolved);
    public static DuctPeer Element(long elementId, int connector) => new(DuctPeerKind.Element, new DuctRef(elementId, connector));
    public static DuctPeer Excluded(long elementId, int connector) => new(DuctPeerKind.Excluded, new DuctRef(elementId, connector));
    public static DuctRef? ElementTargetOf(DuctConnector c) => c.Peer.Kind == DuctPeerKind.Element ? c.Peer.Target : null;
    public static bool IsVacant(DuctConnector c) => c.Peer.Kind == DuctPeerKind.Vacant;
}

[Description(
    "One physical HVAC connector. Kind is \"end\" or \"curve\" (a tap on a duct's side). Direction is Revit's\n" +
    "(in, out, bidirectional); flow direction for the solver comes from the root, never from this.\n" +
    "FlowCfm is Revit's connector flow, read only on the legacy engine: under network-based calculations the getter can\n" +
    "crash Revit 2025 (pressure-drop ledger, W3).\n" +
    "Facing is Connector.CoordinateSystem.BasisZ, the unit axis the connector faces out of its owner, and WidthAxis its\n" +
    "BasisX on a rectangular or oval connector (the side WidthIn runs along), both model coordinates; null when Revit\n" +
    "gives no frame and in snapshots taken before they were read.\n" +
    "IsPrimary and IsSecondary are a duct fitting's MEPConnectorInfo flags (by family convention a tee's run legs);\n" +
    "null on any other element and in snapshots taken before they were read.\n" +
    "Peer is the single typed physical connection state: vacant, element(target), unresolved, or excluded(target).\n            ")]
public sealed record DuctConnector(
    int Index,
    string Kind,
    double[] Point,
    DuctShape Shape,
    string Size,
    double? DiameterIn,
    double? WidthIn,
    double? HeightIn,
    double? FlowCfm,
    string Direction,
    string? Classification,
    DuctPeer Peer,
    double? AreaFt2 = null,
    double[]? Facing = null,
    double[]? WidthAxis = null,
    bool? IsPrimary = null,
    bool? IsSecondary = null);

[Description("One stated or reported value with its unit and provenance.")]
public sealed record DuctFact(string Key, double? Value, string? Text, string Unit, DuctProvenance Provenance);

[Description(
    "PhaseCreated and PhaseDemolished name the element's phases (null when it has none, or none demolished it).\n" +
    "FlowParameter, on a terminal, is the TerminalFlow slot that supplied its terminalFlow fact; on equipment, the\n" +
    "FanFlow slot that supplied its fanFlow fact; null when none did.\n            ")]
public sealed record DuctNode(
    long Id,
    DuctNodeKind Kind,
    string Category,
    string? Family,
    string? Type,
    string? PartType,
    long? LevelId,
    double[]? Point,
    string? GroupId,
    string? SystemName,
    string? Classification,
    IReadOnlyList<DuctConnector> Connectors,
    IReadOnlyList<DuctFact> Facts,
    string UniqueId,
    DuctLoss? Loss = null,
    DuctTerminalDrop? TerminalDrop = null,
    string? Label = null,

    string? PhaseCreated = null,
    string? PhaseDemolished = null,
    string? FlowParameter = null,
    string? Reason = null);

public sealed record DuctRoughness(double ValueFt, DuctProvenance Provenance);

[Description("What Revit reports on the segment. Partial in most models; a check, never an input.")]
public sealed record DuctRevitValues(
    double? FlowCfm,
    double? VelocityFpm,
    double? FrictionInWgPer100Ft,
    double? PressureDropInWg);

[Description("The native path form; samples alone do not certify nonlinear curve arclength stations.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctCurveKind {
    [EnumMember(Value = "line")] Line,
    [EnumMember(Value = "arc")] Arc,
    [EnumMember(Value = "flex-polyline")] FlexPolyline,
    [EnumMember(Value = "other")] Other
}

[Description(
    "PhaseCreated and PhaseDemolished as on DuctNode. InsulationIn is the host's\n" +
    "RBS_REFERENCE_INSULATION_THICKNESS in inches (null when none): the separate DuctInsulation element is never read.\n            ")]
public sealed record DuctSegment(
    long Id,
    DuctSegmentKind Kind,
    DuctCurveKind CurveKind,
    string? Type,
    DuctShape Shape,
    string Size,
    double? DiameterIn,
    double? WidthIn,
    double? HeightIn,
    double LengthFt,
    IReadOnlyList<double[]> Polyline,
    long? LevelId,
    string? GroupId,
    string? SystemName,
    string? Classification,
    DuctRoughness Roughness,
    DuctRevitValues Revit,
    IReadOnlyList<DuctConnector> Connectors,
    string UniqueId,
    string? PhaseCreated = null,
    string? PhaseDemolished = null,
    string? Reason = null,
    double? InsulationIn = null);

[Description("Pass-1 flow: terminal design flow summed up the tree from the single root. At a tapped duct it is the upstream-end flow.")]
public sealed record DuctFlow(long SegmentId, double Cfm, DuctProvenance Provenance);

public sealed record DuctIssue(
    string Id,
    DuctIssueKind Kind,
    long ElementId,
    int? Connector,
    double[]? Point,
    string Note,
    DuctNear? Near = null,
    DuctInline? Inline = null,
    IReadOnlyList<long>? LoopMembers = null);

[Description(
    "Where an inline part sits: SegmentId the straight duct whose body holds both its open ports, AtFt along that duct\n" +
    "from its first polyline point, Ports the part's two connector indices, the one facing the duct's first point first.\n            ")]
public sealed record DuctInline(long SegmentId, double AtFt, IReadOnlyList<int> Ports);

[Description(
    "The neighbourhood of one open end, measured from its connector (point, outward axis), never decided: which of\n" +
    "these a calculation joins, and under which ruling, is the pricing engine's. Ports: every connector of every\n" +
    "other element within CandidateBoxIn, vacant or not. Faces: where the end's axis lands on a duct side, a capped\n" +
    "end or an open connector's mouth within 2 in. Bodies: each duct side piece nearby, with the closest distance\n" +
    "and, when the end sits off the side away from its ends, the tap point on its surface within 24 in.\n            ")]
public sealed record DuctNear(
    IReadOnlyList<DuctNearPort> Ports,
    IReadOnlyList<DuctNearFace> Faces,
    IReadOnlyList<DuctNearBody> Bodies);

[Description(
    "Another connector near an open end, measured physically without engineering-rule decisions.\n" +
    "GapIn: centre to centre, in. FacingDot: cosine of the two outward axes (null when either is unknown).\n" +
    "AxialIn: signed distance along this open end's outward axis, in (positive ahead, negative behind/overlapping;\n" +
    "null when this end's outward axis is unknown). LateralIn: nonnegative perpendicular distance off this open\n" +
    "end's outward axis, in (null when this end's outward axis is unknown). PartnerVacant: true only when the partner\n" +
    "connector's Peer.Kind is Vacant; element, unresolved, and excluded ports report false and are excluded from auto-join.\n" +
    "CappedBy: the end cap occupying this connector (a fact of the model); a heal there replaces the cap with a transition.\n            ")]
public sealed record DuctNearPort(
    long ElementId,
    int Connector,
    double GapIn,
    double? FacingDot,
    double? AxialIn,
    double? LateralIn,
    bool PartnerVacant,
    long? CappedBy = null);

[Description(
    "The end's axis landing on a face within 2 in. Kind \"collar\": an open connector's mouth (Connector set);\n" +
    "\"tap\": a duct side or an end a cap closes (Connector null, AtFt along the duct, Point on its centerline). GapIn\n" +
    "is signed: negative is inside the face. FacingDot: cosine of the end's outward axis and the face's outward\n" +
    "axis or normal (null when unknown).\n            ")]
public sealed record DuctNearFace(string Kind, long ElementId, int? Connector, double GapIn, double? FacingDot, double? AtFt, double[]? Point);

[Description("One duct side piece near an end: GapIn its closest distance; TapGapIn and TapPoint the surface point a tap would land on.")]
public sealed record DuctNearBody(long SegmentId, double GapIn, double? TapGapIn, double[]? TapPoint);

public sealed record DuctCoverage(int Have, int Of);

[Description("One real query, printed verbatim in Query, and how much of the model it answered.")]
public sealed record DuctLayer(string Key, string Title, string Query, DuctCoverage Coverage, DuctProvenance Provenance);
