using Pe.Shared.RevitData.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Ducts;

// The `ducts.snapshot` contract: one read-only census of every duct network in one project document.
// Units are converted at the collector: feet, inches, CFM, fpm, in-wg. Points are [x, y, z] model feet.
// Facts and issues come from here; readiness under a person's assumptions is derived by the web route.

/// <summary>Where a value came from. The route prints it beside the value.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctProvenance {
    /// <summary>Read from element geometry or connector topology.</summary>
    [EnumMember(Value = "geometry")] Geometry,
    /// <summary>A value Revit computed or stores (duct Flow, Velocity, Pressure Drop).</summary>
    [EnumMember(Value = "revit-reported")] RevitReported,
    /// <summary>A value Revit ships as its default and nobody changed (roughness 0.0003 ft).</summary>
    [EnumMember(Value = "revit-default")] RevitDefault,
    /// <summary>A value a designer typed (terminal design flow, fan static).</summary>
    [EnumMember(Value = "designer-stated")] DesignerStated,
    /// <summary>Computed by this census from other facts (pass-1 flow).</summary>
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

/// <summary>
///     Model health (ducts LEDGER 2026-10-29): what is true of the model whatever is calculated, keyed by element and
///     connector, never by group. Pricing findings (leg flow, shared leg, flow mismatch, not priced, implausible loss,
///     equipment pairing, velocity over) need a named fan and are the TypeScript sheet's.
/// </summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctIssueKind {
    /// <summary>A physical connector on a duct, fitting, accessory, terminal or equipment with nothing attached. Caps are not open ends. Carries <see cref="DuctNear" />.</summary>
    [EnumMember(Value = "open-end")] OpenEnd,
    /// <summary>
    ///     A two-port accessory or fitting lying inside one straight duct's body, aligned with its run, neither port connected
    ///     (a damper dropped into a duct). Keyed by the part; carries <see cref="DuctInline" />, the host it sits in.
    /// </summary>
    [EnumMember(Value = "inline")] Inline,
    /// <summary>The read's connector graph (equipment cut out) has a cycle; the element closes one.</summary>
    [EnumMember(Value = "loop")] Loop,
    /// <summary>A duct shorter than 3 in: a connector stub between fittings.</summary>
    [EnumMember(Value = "stub")] Stub,
    /// <summary>A connected joint whose two connectors state different air classifications (supply meets return).</summary>
    [EnumMember(Value = "air-type-change")] AirTypeChange,
    /// <summary>Round under 3 in or over 36 in; rectangular side under 2.5 in or aspect over 8.</summary>
    [EnumMember(Value = "implausible-size")] ImplausibleSize,
    /// <summary>A flex duct whose type roughness is the Revit default, which is the rigid galvanized value.</summary>
    [EnumMember(Value = "default-flex-roughness")] DefaultFlexRoughness,
    /// <summary>An accessory with no pressure drop stated.</summary>
    [EnumMember(Value = "no-component-drop")] NoComponentDrop,
    /// <summary>A terminal with no design flow.</summary>
    [EnumMember(Value = "no-terminal-flow")] NoTerminalFlow,
    /// <summary>A segment whose Revit-reported velocity is 2000 fpm or more.</summary>
    [EnumMember(Value = "high-velocity")] HighVelocity
}

/// <summary>
///     Optional: which parameters carry the designer-stated values (absent reads the defaults), and LabelParameter, the
///     instance parameter whose string value names equipment for people (absent reads the firm tag, PE_G___TagInstance:
///     PE's alternative to the built-in Mark, never the Mark itself).
/// </summary>
public sealed record DuctSnapshotRequest(
    DuctParameterSlotOverrides? Slots = null,
    string? LabelParameter = "PE_G___TagInstance", // firm-default: PE_* names belong in firm config, not code (kaitpw 2026-10-20, later)
    DuctSnapshotSelector? Selector = null);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctSelectorKind {
    /// <summary>Every duct network in the document, grouped and analysed (the shape being replaced by the path engine, ducts MAP 2026-10-27).</summary>
    [EnumMember(Value = "document")] Document,
    /// <summary>Exactly the named elements, raw: no groups, roots, flows or systems; health without open-end neighbourhoods.</summary>
    [EnumMember(Value = "ids")] Ids,
    /// <summary>A connector walk from one element's HVAC ports (ducts MAP "Where the data comes from", row 1), raw, with open-end candidates.</summary>
    [EnumMember(Value = "from")] From,
    /// <summary>The fan roster's read: every HVAC equipment node and air terminal, raw, plus Revit's systems without sections; health without open-end neighbourhoods.</summary>
    [EnumMember(Value = "roster")] Roster,
    /// <summary>
    ///     The named Revit systems' networks, grouped and analysed exactly as `document` is: the network page's read (the
    ///     whole-document read outgrew the 16 MiB bridge frame on cloud Chadds, 2026-10-29).
    /// </summary>
    [EnumMember(Value = "systems")] Systems
}

/// <summary>
///     Which elements the snapshot reads. Kind `document` is the default and the shape every existing caller gets. Kind
///     `ids` reads Ids. Kind `from` walks Revit connectors outward from UnitId's HVAC ports (PortIndex names one
///     connector id; absent walks every port) through ducts, flex, fittings, accessories and equipment (equipment is a
///     leg, never a cut: the roster decides stops later), stopping at an air terminal, an open end, or MaxHops elements
///     deep (default 2000). At every open end a box CandidateBoxIn inches on a side (default 36) around the connector is
///     searched for MEP elements, which join the output marked `open-end-candidate` so a join can be inferred. Every kind
///     reports model health (Issues) under CandidateBoxIn (<see cref="DuctHealthTolerances" />). Kind
///     `systems` reads SystemIds (MechanicalSystem ids): each system's DuctNetwork, Elements and base equipment, grown
///     along connectors to whole groups (a group is a connected component, so one the systems touch is never cut), and
///     answers in the `document` shape with Systems holding only the named systems.
/// </summary>
public sealed record DuctSnapshotSelector(
    DuctSelectorKind Kind = DuctSelectorKind.Document,
    IReadOnlyList<long>? Ids = null,
    long? UnitId = null,
    int? PortIndex = null,
    int? MaxHops = null,
    double? CandidateBoxIn = null,
    IReadOnlyList<long>? SystemIds = null);

/// <summary>Reason a node or segment is in a `from` snapshot: reached by the connector walk, or found in an open end's candidate box.</summary>
public static class DuctWalkReason {
    public const string Walked = "walked";
    public const string OpenEndCandidate = "open-end-candidate";
}

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctUncoveredPeerReason {
    /// <summary>Revit threw while reading this connector's peers or a system seed (connector -1).</summary>
    [EnumMember(Value = "read-failed")] ReadFailed,
    /// <summary>Revit reported IsConnected == true, but no different-owner End/Curve peer survived filtering.</summary>
    [EnumMember(Value = "unresolved")] Unresolved,
    /// <summary>Revit resolved an End/Curve peer on another element outside the walkable duct categories.</summary>
    [EnumMember(Value = "excluded")] Excluded
}

/// <summary>One connector (or system seed when Connector == -1) whose physical peer could not be walked into coverage.</summary>
public sealed record DuctUncoveredPeer(DuctRef Ref, DuctUncoveredPeerReason Reason);

/// <summary>
///     The `from` walk's summary. Hops is the deepest element depth reached from the start; ElementsReached counts walked
///     elements (the start included, candidates excluded); Truncated is true when MaxHops cut the walk or an open end's
///     box held more than the candidate cap and was counted, not listed, or a peer read failed.
///     UncoveredPeers names every connector whose physical peer could not be walked (read-failed, unresolved, or excluded), never an open end.
/// </summary>
public sealed record DuctWalk(
    long StartId,
    int Hops,
    int ElementsReached,
    int OpenEnds,
    IReadOnlyList<DuctOpenEnd> Candidates,
    bool Truncated,
    long ElapsedMs,
    IReadOnlyList<DuctUncoveredPeer> UncoveredPeers);

/// <summary>Completeness of physical growth for a systems selector; failed, unresolved, or excluded peers are not open ends.</summary>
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
/// <summary>Document-wide membership, including off-walk instances. Basis is the snapshot Document.ReadAt in round-trip format.</summary>
public sealed record DuctFanParameterCohort(string Parameter, DuctParameterOwner Owner, IReadOnlyList<DuctParameterMember> Members, string Basis, bool Complete);

/// <summary>One open end the walk stopped at and what the candidate box around it held (CandidateCount first, cheap; CandidateIds only under the cap).</summary>
public sealed record DuctOpenEnd(long ElementId, int Connector, double[] Point, int CandidateCount, IReadOnlyList<long> CandidateIds);

/// <summary>
///     Parameter names the census reads, instance first and then type. RequiredEsp (in-wg) and FanFlow (CFM) on HVAC
///     equipment, ComponentDrop (in-wg) on accessories, TerminalDrop (in-wg) and TerminalFlow (CFM) on terminals,
///     FittingCoefficient (a number) on fittings: the family's own loss coefficient, which the Pe loss server reads
///     live (the configurable door, kaitpw 2026-10-08).
/// </summary>
public sealed record DuctParameterSlotOverrides(
    string? RequiredEsp = null,
    string? RatedEsp = null,
    string? FanFlow = null,
    string? ComponentDrop = null,
    string? TerminalDrop = null,
    string? FittingCoefficient = null,
    string? TerminalFlow = null) {
    // firm-default: PE_* names belong in firm config, not code (kaitpw 2026-10-20, later).
    private static readonly DuctParameterSlots Defaults = new(
        "PE_M_Fan_ExternalStaticPressure", null, "PE_M_Fan_AirFlowDesign", "Pressure Drop",
        "PE_M_Grd_ExternalStaticPressure", DuctParameterSlots.DefaultFittingCoefficient, "PE_M_Grd_AirFlow");

    /// <summary>Resolve request overrides over the C# defaults; stored slots are write receipts only.</summary>
    // R3: RequiredEsp absent/null uses the C# default; "" is explicit none; a nonblank name targets that parameter.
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
        Name(this.TerminalFlow, Defaults.TerminalFlow));
    }

    private static string Name(string? authored, string fallback) =>
        !string.IsNullOrWhiteSpace(authored) ? authored : fallback;
}

/// <summary>Complete parameter names after request override and C# default resolution.</summary>
public sealed record DuctParameterSlots(
    [property: JsonProperty(NullValueHandling = NullValueHandling.Include, DefaultValueHandling = DefaultValueHandling.Include)] string? RequiredEsp,
    string? RatedEsp,
    string FanFlow,
    string ComponentDrop,
    string TerminalDrop,
    string FittingCoefficient,
    string TerminalFlow) {
    public const string DefaultFittingCoefficient = "Pe_C";
}

/// <summary>
///     Store is Pe's `_PE_DuctLosses` provenance blob, absent when the model has none. StoreError is set instead when
///     the blob is unreadable and StoreReplacement identifies the bytes a later apply would preserve.
///     AirflowCandidates are the air flow parameters the terminals carry, the picker for the TerminalFlow slot;
///     FanFlowCandidates the same over HVAC equipment, the picker for the FanFlow slot (coverage per group the unit roots).
///     Evidence is the read's native evidence (<see cref="DuctEvidence" />): a duct write sends it back, unchanged, as
///     part of its expectation.
/// </summary>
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
    DuctEvidence? Evidence = null) {
    public DuctFanVocabulary Vocabulary => DuctFanVocabulary.All;
}

/// <summary>
///     The spatial search bounds Issues were measured under, the one home for open-end neighbourhoods.
///     CandidateBoxIn: an open end's neighbourhood, inches either way of its connector (a duct body counts when its
///     centerline comes within it plus half its largest side). Engineering join thresholds live in TypeScript.
/// </summary>
public sealed record DuctHealthTolerances(double CandidateBoxIn);

/// <summary>
///     One parameter a terminal's design airflow could be read from (pressure-drop ledger, 2026-10-20: the airflow read
///     slot is a walk step). Slot is the parameter name, the TerminalFlow slot value that reads it; Where is instance or
///     type; Shared is true for a shared parameter. A terminal's built-in `Flow` (RBS_DUCT_FLOW_PARAM, the connector's
///     flow) is the instance candidate `Flow`. Have counts terminals with a nonzero value, Of every terminal; Groups the
///     same per group, for groups where any terminal has one.
/// </summary>
public sealed record DuctAirflowCandidate(
    string Slot,
    string Where,
    bool Shared,
    int Have,
    int Of,
    IReadOnlyList<DuctGroupCoverage> Groups);

public sealed record DuctGroupCoverage(string GroupId, int Have, int Of);

/// <summary>
///     The document's phases, Document.Phases in order (earliest first), and Views: how many non-template plan and 3D
///     views show each phase (VIEW_PHASE) under each phase filter (VIEW_PHASE_FILTER), most first. A firm models what its
///     views show; an element in a phase no view shows is often forgotten (pressure-drop ledger, 2026-10-19).
/// </summary>
public sealed record DuctPhases(IReadOnlyList<string> Order, IReadOnlyList<DuctPhaseViews> Views);

/// <summary>Count views show Phase (null when a view has none) under Filter (null when none).</summary>
public sealed record DuctPhaseViews(string? Phase, string? Filter, int Count);

/// <summary>Physical XYZ and segment LengthFt preserve native model-foot binary64 values; other facts retain their stated units/rounding.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctCoordinateEncoding {
    [EnumMember(Value = "native-double")] NativeDouble
}

/// <summary>
///     The document read, when, and how long the read took. NetworkBasedCalculations is DuctSettings' engine switch:
///     read only: the snapshot guards an access violation on it, and apply never sets it (pressure-drop ledger).
/// </summary>
public sealed record DuctDocument(string Title, DateTimeOffset ReadAt, long ElapsedMs, bool NetworkBasedCalculations);

/// <summary>
///     One supply, return or exhaust MechanicalSystem as Revit reports it: the check beside Pe's own solve.
///     CriticalPath is GetCriticalPathSectionNumbers(); empty when Revit found none.
/// </summary>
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

/// <summary>One MEPSection: Revit's run of elements carrying one flow.</summary>
public sealed record DuctSection(int Number, double? FlowCfm, double? TotalPressureLossInWg, IReadOnlyList<long> ElementIds);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctLossMethod {
    [EnumMember(Value = "not-defined")] NotDefined,
    /// <summary>Revit's "Coefficient from ASHRAE Table": read only; it keeps a stale per-leg slot across method switches, so Pe never writes it (pressure-drop ledger 2026-10-08, 2026-10-12).</summary>
    [EnumMember(Value = "ashrae-table")] AshraeTable,
    [EnumMember(Value = "specific-coefficient")] SpecificCoefficient,
    [EnumMember(Value = "specific-loss")] SpecificLoss,
    /// <summary>Pe's own loss server: the family's coefficient parameter (the FittingCoefficient slot) when it has one, else each leg priced live from the rule's ASHRAE table.</summary>
    [EnumMember(Value = "pe-server")] PeServer,
    /// <summary>A server this census does not know, or no server parameter.</summary>
    [EnumMember(Value = "other")] Other
}

/// <summary>
///     A fitting's or accessory's loss state: the server in RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM and the string
///     fields of that server's entity on the instance, verbatim in Fields. Table, Coefficient and SpecificLossInWg are
///     read from them. RevitPressureDropInWg is the element's own RBS_DUCT_PRESSURE_DROP (RBS_PRESSURE_DROP is empty under a stored ASHRAE table).
/// </summary>
public sealed record DuctLoss(
    DuctLossMethod Method,
    string? ServerId,
    string? Table,
    double? Coefficient,
    double? SpecificLossInWg,
    double? RevitPressureDropInWg,
    IReadOnlyDictionary<string, string> Fields);

/// <summary>
///     A terminal's drop. AssignedPressureDropInWg is the first HVAC connector's AssignedPressureDrop; ConnectorLossMethod
///     its AssignedDuctLossMethod (NotDefined, Coefficient, SpecificLoss). Writable is true only for SpecificLoss, and
///     is necessary, not sufficient: Revit refuses the connector setter on a family's Specific Loss connector too (W3), so
///     ducts.apply writes the instance parameter the family binds to it, named by the TerminalDrop slot.
///     CatalogDropInWg is the TerminalDrop slot, if one is named.
/// </summary>
public sealed record DuctTerminalDrop(
    double? AssignedPressureDropInWg,
    string? ConnectorLossMethod,
    bool Writable,
    double? CatalogDropInWg);

/// <summary>A level; ElevationFt is Level.ProjectElevation (geometry frame), never Level.Elevation.</summary>
public sealed record DuctLevel(long Id, string Name, double ElevationFt);

/// <summary>
///     A connected duct network with equipment cut out: the unit a solver runs on. Id is "g" plus the smallest
///     element id in it, stable while that element exists. RootIds are the equipment it hangs off. IssueIds index the
///     health findings on its elements (issues are keyed by element, never by group).
/// </summary>
public sealed record DuctGroup(
    string Id,
    IReadOnlyList<long> RootIds,
    IReadOnlyList<string> Classifications,
    IReadOnlyList<string> SystemNames,
    int TerminalCount,
    int ElementCount,
    int Loops,
    IReadOnlyList<string> IssueIds);

/// <summary>What a connector touches: an element id and that element's connector index.</summary>
public sealed record DuctRef(long ElementId, int Connector);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctPeerKind {
    /// <summary>Revit reports IsConnected == false: positively vacant.</summary>
    [EnumMember(Value = "vacant")] Vacant,
    /// <summary>Connected to a walkable HVAC End/Curve peer; Target names that element and connector.</summary>
    [EnumMember(Value = "element")] Element,
    /// <summary>Connected in Revit, but no different-owner End/Curve peer survived filtering.</summary>
    [EnumMember(Value = "unresolved")] Unresolved,
    /// <summary>Connected to an End/Curve peer on another element outside the walkable duct categories; Target names that peer.</summary>
    [EnumMember(Value = "excluded")] Excluded
}

/// <summary>
///     Single typed physical connection state for a connector. Only Kind == Vacant qualifies as an open end
///     or auto-join partner. Target is required for Element and Excluded, and forbidden for Vacant and Unresolved.
/// </summary>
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
    public static DuctPeer Element(DuctRef target) => new(DuctPeerKind.Element, target);
    public static DuctPeer Excluded(long elementId, int connector) => new(DuctPeerKind.Excluded, new DuctRef(elementId, connector));
    public static DuctPeer Excluded(DuctRef target) => new(DuctPeerKind.Excluded, target);
    public static DuctRef? ElementTargetOf(DuctConnector c) => c.Peer.Kind == DuctPeerKind.Element ? c.Peer.Target : null;
    public static bool IsVacant(DuctConnector c) => c.Peer.Kind == DuctPeerKind.Vacant;
}

/// <summary>
///     One physical HVAC connector. Kind is "end" or "curve" (a tap on a duct's side). Direction is Revit's
///     (in, out, bidirectional); flow direction for the solver comes from the root, never from this.
///     FlowCfm is Revit's connector flow, read only on the legacy engine: under network-based calculations the getter can
///     crash Revit 2025 (pressure-drop ledger, W3).
///     Facing is Connector.CoordinateSystem.BasisZ, the unit axis the connector faces out of its owner, and WidthAxis its
///     BasisX on a rectangular or oval connector (the side WidthIn runs along), both model coordinates; null when Revit
///     gives no frame and in snapshots taken before they were read.
///     IsPrimary and IsSecondary are a duct fitting's MEPConnectorInfo flags (by family convention a tee's run legs);
///     null on any other element and in snapshots taken before they were read.
///     Peer is the single typed physical connection state: vacant, element(target), unresolved, or excluded(target).
/// </summary>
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

/// <summary>One stated or reported value with its unit and provenance.</summary>
public sealed record DuctFact(string Key, double? Value, string? Text, string Unit, DuctProvenance Provenance);

/// <summary>
///     PhaseCreated and PhaseDemolished name the element's phases (null when it has none, or none demolished it).
///     FlowParameter, on a terminal, is the TerminalFlow slot that supplied its terminalFlow fact; on equipment, the
///     FanFlow slot that supplied its fanFlow fact; null when none did.
/// </summary>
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

/// <summary>What Revit reports on the segment. Partial in most models; a check, never an input.</summary>
public sealed record DuctRevitValues(
    double? FlowCfm,
    double? VelocityFpm,
    double? FrictionInWgPer100Ft,
    double? PressureDropInWg);

/// <summary>The native path form; samples alone do not certify nonlinear curve arclength stations.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctCurveKind {
    [EnumMember(Value = "line")] Line,
    [EnumMember(Value = "arc")] Arc,
    [EnumMember(Value = "flex-polyline")] FlexPolyline,
    [EnumMember(Value = "other")] Other
}

/// <summary>
///     PhaseCreated and PhaseDemolished as on <see cref="DuctNode" />. InsulationIn is the host's
///     RBS_REFERENCE_INSULATION_THICKNESS in inches (null when none): the separate DuctInsulation element is never read.
/// </summary>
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

/// <summary>Pass-1 flow: terminal design flow summed up the tree from the single root. At a tapped duct it is the upstream-end flow.</summary>
public sealed record DuctFlow(long SegmentId, double Cfm, DuctProvenance Provenance);

/// <summary>
///     One model-health finding. Id is "kind:elementId" plus ":connector" when Connector is set; an assumption verdict
///     keys on it. Near is set on an open end: what lies within the candidate box of it. A `roster` or `ids` read does not
///     measure it (null there). LoopMembers is set on a canonical `loop:<min member>` issue with sorted member ids.
/// </summary>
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

/// <summary>
///     Where an inline part sits: SegmentId the straight duct whose body holds both its open ports, AtFt along that duct
///     from its first polyline point, Ports the part's two connector indices, the one facing the duct's first point first.
/// </summary>
public sealed record DuctInline(long SegmentId, double AtFt, IReadOnlyList<int> Ports);

/// <summary>
///     The neighbourhood of one open end, measured from its connector (point, outward axis), never decided: which of
///     these a calculation joins, and under which ruling, is the pricing engine's. Ports: every connector of every
///     other element within CandidateBoxIn, vacant or not. Faces: where the end's axis lands on a duct side, a capped
///     end or an open connector's mouth within 2 in. Bodies: each duct side piece nearby, with the closest distance
///     and, when the end sits off the side away from its ends, the tap point on its surface within 24 in.
/// </summary>
public sealed record DuctNear(
    IReadOnlyList<DuctNearPort> Ports,
    IReadOnlyList<DuctNearFace> Faces,
    IReadOnlyList<DuctNearBody> Bodies);

/// <summary>
///     Another connector near an open end, measured physically without engineering-rule decisions.
///     GapIn: centre to centre, in. FacingDot: cosine of the two outward axes (null when either is unknown).
///     AxialIn: signed distance along this open end's outward axis, in (positive ahead, negative behind/overlapping;
///     null when this end's outward axis is unknown). LateralIn: nonnegative perpendicular distance off this open
///     end's outward axis, in (null when this end's outward axis is unknown). PartnerVacant: true only when the partner
///     connector's Peer.Kind is Vacant; element, unresolved, and excluded ports report false and are excluded from auto-join.
///     CappedBy: the end cap occupying this connector (a fact of the model); a heal there replaces the cap with a transition.
/// </summary>
public sealed record DuctNearPort(
    long ElementId,
    int Connector,
    double GapIn,
    double? FacingDot,
    double? AxialIn,
    double? LateralIn,
    bool PartnerVacant,
    long? CappedBy = null);

/// <summary>
///     The end's axis landing on a face within 2 in. Kind "collar": an open connector's mouth (Connector set);
///     "tap": a duct side or an end a cap closes (Connector null, AtFt along the duct, Point on its centerline). GapIn
///     is signed: negative is inside the face. FacingDot: cosine of the end's outward axis and the face's outward
///     axis or normal (null when unknown).
/// </summary>
public sealed record DuctNearFace(string Kind, long ElementId, int? Connector, double GapIn, double? FacingDot, double? AtFt, double[]? Point);

/// <summary>One duct side piece near an end: GapIn its closest distance; TapGapIn and TapPoint the surface point a tap would land on.</summary>
public sealed record DuctNearBody(long SegmentId, double GapIn, double? TapGapIn, double[]? TapPoint);

public sealed record DuctCoverage(int Have, int Of);

/// <summary>One real query, printed verbatim in Query, and how much of the model it answered.</summary>
public sealed record DuctLayer(string Key, string Title, string Query, DuctCoverage Coverage, DuctProvenance Provenance);
