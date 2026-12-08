using Newtonsoft.Json;

namespace Pe.Shared.HostContracts.Operations;

/// <summary>Capture one schedule's definition (never its cell values) as a spec.</summary>
public sealed record ScheduleSpecCaptureRequest(long ScheduleId);

public sealed record ScheduleSpecCaptureData(string ScheduleName, string SpecJson);

/// <summary>Create schedules from saved specs. Supply SpecJson and Source for one schedule, or Items for a batch.</summary>
public sealed record ScheduleSpecApplyRequest(
    string? SpecJson = null,
    PodComposedSource? Source = null,
    IReadOnlyList<ScheduleSpecApplyItem>? Items = null
);

public sealed record ScheduleSpecApplyItem(
    [property: JsonProperty(Required = Required.Always)] string SpecJson,
    [property: JsonProperty(Required = Required.Always)] PodComposedSource Source
);

/// <summary>A batch reports one outcome per item in request order. A single apply returns the flat schedule fields.</summary>
public sealed record ScheduleSpecApplyData(
    long? ScheduleId = null,
    string? ScheduleName = null,
    int? AppliedFieldCount = null,
    IReadOnlyList<string>? Skipped = null,
    IReadOnlyList<string>? Warnings = null,
    string? ReceiptPath = null,
    IReadOnlyList<ScheduleSpecApplyOutcome>? Items = null
) {
    public ScheduleSpecApplyData(ScheduleSpecAppliedData applied)
        : this(applied.ScheduleId, applied.ScheduleName, applied.AppliedFieldCount, applied.Skipped, applied.Warnings, applied.ReceiptPath) { }
}

public sealed record ScheduleSpecApplyOutcome(
    ScheduleSpecAppliedData? Applied = null,
    string? Error = null,
    bool? Uncertain = null,
    bool? NotRun = null
);

public sealed record ScheduleSpecAppliedData(
    long ScheduleId,
    string ScheduleName,
    int AppliedFieldCount,
    IReadOnlyList<string> Skipped,
    IReadOnlyList<string> Warnings,

    /// <summary>`null` when the schedule exists but its run output could not be saved; `warnings` names why.</summary>
    string? ReceiptPath
);
