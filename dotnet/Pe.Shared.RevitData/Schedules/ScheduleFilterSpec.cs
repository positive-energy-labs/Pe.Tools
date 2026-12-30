using System.ComponentModel;
using Pe.Shared.RevitData;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Schedules;

[JsonConverter(typeof(StringEnumConverter))]
public enum ScheduleAuthoredFilterType {
    HasParameter,
    Equal,
    NotEqual,
    GreaterThan,
    GreaterThanOrEqual,
    LessThan,
    LessThanOrEqual,
    Contains,
    NotContains,
    BeginsWith,
    NotBeginsWith,
    EndsWith,
    NotEndsWith,
    IsAssociatedWithGlobalParameter,
    IsNotAssociatedWithGlobalParameter,
    HasValue,
    HasNoValue
}

public record ScheduleFilterSpec {
    public ScheduleFilterSpec() {
    }

    public ScheduleFilterSpec(string fieldName) {
        this.FieldName = fieldName;
    }

    public string FieldName { get; init; } = string.Empty;
    public ScheduleAuthoredFilterType FilterType { get; init; } = ScheduleAuthoredFilterType.Equal;
    public string? Value { get; init; }
}
