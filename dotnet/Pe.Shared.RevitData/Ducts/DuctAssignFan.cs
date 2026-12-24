using System.ComponentModel;
namespace Pe.Shared.RevitData.Ducts;


[Description(
    "SystemId is the MechanicalSystem; UnitId the mechanical equipment to make its base equipment. Expect is the\n" +
    "evidence of the reads the proposal decided from (DuctWriteExpect): without it, or on any difference\n" +
    "the native guard finds, the write and its preview refuse before any transaction. Slots.Label names equipment in\n" +
    "Reason and Check (absent reads the default).\n            ")]
public sealed record DuctAssignFanRequest(long SystemId, long UnitId, DuctWriteExpect? Expect = null, DuctParameterSlotOverrides? Slots = null);

[Description(
    "Outcome: planned (preview), assigned, refused (Reason says why; nothing changed). Connector is the\n" +
    "unit's connector index made the base. Check is the read back's words. Before and After are the system as\n" +
    "Revit reports it (After inside the rolled-back run on preview; null when refused).\n            ")]
public sealed record DuctAssignFanResult(
    bool PreviewOnly,
    long SystemId,
    long UnitId,
    string Outcome,
    string? Reason,
    int? Connector,
    string? Check,
    DuctSystem? Before,
    DuctSystem? After,
    IReadOnlyList<string>? Warnings = null);
