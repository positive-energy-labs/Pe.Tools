using Pe.Revit.Parameters;
using Pe.Shared.RevitData;

namespace Pe.Revit.DocumentData.Parameters;

public static class MeasuredUnitReader {

    public static MeasuredDisplayUnit? Read(Units? units, ForgeTypeId? specTypeId) {
        if (specTypeId == null || specTypeId.Empty())
            return null;
        try {
            if (!SpecUtils.IsSpec(specTypeId) || !ParameterUnitResolver.HasUnit(specTypeId))
                return null;
            var options = units?.GetFormatOptions(specTypeId);
            var unit = options?.GetUnitTypeId();
            if (unit == null || unit.Empty() || unit == UnitTypeId.General)
                return new MeasuredDisplayUnit(specTypeId.TypeId, null, null, null);
            var symbol = options!.CanHaveSymbol() ? options.GetSymbolTypeId() : null;
            return new MeasuredDisplayUnit(
                specTypeId.TypeId,
                unit.TypeId,
                ParameterUnitResolver.GetUnitLabel(unit),
                symbol == null || symbol.Empty() ? null : ParameterUnitResolver.GetSymbolLabel(symbol));
        } catch (Exception exception) {
            return new MeasuredDisplayUnit(specTypeId.TypeId, null, null, null,
                $"Revit could not read the display unit of '{specTypeId.TypeId}': {exception.Message}");
        }
    }

    public static MeasuredDisplayUnit? Read(Units? units, string? specTypeId) =>
        string.IsNullOrWhiteSpace(specTypeId) ? null : Read(units, new ForgeTypeId(specTypeId));
}
