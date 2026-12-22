using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Ducts;


[Description("Inspect only these known project elements. IDs belong to the current exact open document.")]
public sealed record DuctPortsRequest([property: JsonRequired] IReadOnlyList<long> ElementIds) {
    public const int MaxElements = 32;

    public IReadOnlyList<long> UniqueElementIds() {
        if (ElementIds is null || ElementIds.Count is 0 or > MaxElements || ElementIds.Any(id => id <= 0))
            throw new ArgumentException($"elementIds must contain 1 to {MaxElements} positive element IDs.");
        return ElementIds.Distinct().ToArray();
    }
}

[Description("Exact live port geometry in host-model internal feet; read connector IDs again after regeneration.")]
public sealed record DuctPortsData(string DocumentTitle, DateTimeOffset ReadAtUtc, bool NetworkBasedCalculations,
    IReadOnlyList<DuctPortElement> Elements);

public sealed record DuctPortElement(long ElementId, DuctElementLevel Level, IReadOnlyList<DuctPhysicalPort> Ports);

[Description(
    "Element.LevelId as Revit reports it (a duct's reference level, an instance's level). Absent when Revit reports no level; never inferred " +
    "from elevation.")]
public sealed record DuctElementLevel(DuctReadState State, long? Id, string? Name, string? Error);

[Description("One physical HVAC End/Curve port. Raw connector axes; BasisZ is approach orientation, not airflow direction.")]
public sealed record DuctPhysicalPort(int ConnectorId, string Kind, double[] OriginFt,
    double[] BasisX, double[] BasisY, double[] BasisZ,
    DuctShape Shape, double? DiameterIn, double? WidthIn, double? HeightIn, bool IsConnected,
    IReadOnlyList<DuctRef> PhysicalPeers,
    DuctPortSystem System, DuctPortDirection Direction, DuctPortFlow RevitFlow, DuctPortFlow AssignedFlow,
    DuctFlowParameter FlowParameter);

[Description("How one optional port fact read went. Only `value` carries data; a failed fact never fails its port row.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum DuctReadState {
    [EnumMember(Value = "value")] Value,
    [EnumMember(Value = "absent")] Absent,
    [EnumMember(Value = "error")] Error
}

[Description(
    "The connector's MEP system as Revit reports it: the system element, its system type element (GetTypeId), and the MechanicalSystem " +
    "classification. Membership only, not design intent.")]
public sealed record DuctPortSystem(DuctReadState State, long? Id, string? Name, long? TypeId, string? Classification, string? Error);

[Description("Connector.Direction as Revit reports it (in, out, bidirectional); never derived from BasisZ.")]
public sealed record DuctPortDirection(DuctReadState State, string? Value, string? Error);

[Description(
    "A connector flow in CFM. `revitFlow` is Connector.Flow (Revit-calculated; absent under network-based calculations, where the getter can " +
    "crash Revit); `assignedFlow` is Connector.AssignedFlow (the connector's preset flow). Neither is the family flow input, and neither is " +
    "design intent.")]
public sealed record DuctPortFlow(DuctReadState State, double? Cfm, string? Error);

[Description(
    "The element parameter the family associates with this connector's Flow (RBS_DUCT_FLOW_PARAM); `provenance` names how it was matched. " +
    "Absent means unknown demand provenance, not zero demand.")]
public sealed record DuctFlowParameter(DuctReadState State, long? Id, string? Name, string? Guid, bool? Writable,
    bool? HasValue, double? Cfm, string? Provenance, string? Error);
