using Pe.Shared.HostContracts.SettingsStorage;
using Pe.Revit.DocumentData.Schedules.Authored.ValueDomains;
using Pe.Shared.StorageRuntime.Capabilities;

namespace Pe.Revit.SettingsRuntime.Json.ValueDomains;

public sealed class UnitTypeIdValueDomain()
    : SettingsValueDomainBase(ValueDomainKeys.UnitTypeIds) {
    public override ValueTask<IReadOnlyList<FieldOptionItem>> GetOptionsAsync(
        ValueDomainExecutionContext context,
        CancellationToken cancellationToken = default
    ) => new(ScheduleFieldFormatValueDomain.GetUnitOptions()
        .Select(option => new FieldOptionItem(option.Value, option.Label, null))
        .ToList());
}

public sealed class SymbolTypeIdValueDomain()
    : SettingsValueDomainBase(ValueDomainKeys.SymbolTypeIds) {
    public override ValueTask<IReadOnlyList<FieldOptionItem>> GetOptionsAsync(
        ValueDomainExecutionContext context,
        CancellationToken cancellationToken = default
    ) {
        var unitValue = context.TryGetContextValue(ValueDomainContextKeys.UnitTypeId, out var unitTypeId)
            ? unitTypeId
            : null;

        return new(ScheduleFieldFormatValueDomain.GetSymbolOptions(unitValue)
            .Select(option => new FieldOptionItem(option.Value, option.Label, null))
            .ToList());
    }
}
