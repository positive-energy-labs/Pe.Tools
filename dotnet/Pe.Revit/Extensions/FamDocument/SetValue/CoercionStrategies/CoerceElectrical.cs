using Pe.Revit.Extensions.FamDocument.SetValue.Utils;
using Pe.Revit.Global;

namespace Pe.Revit.Extensions.FamDocument.SetValue.CoercionStrategies;

public class CoerceElectrical : ICoercionStrategy {
    private static readonly Dictionary<string, ForgeTypeId> ExplicitUnits = new(StringComparer.Ordinal) {
        [SpecTypeId.ElectricalPotential.TypeId] = UnitTypeId.Volts,
        [SpecTypeId.Current.TypeId] = UnitTypeId.Amperes,
        [SpecTypeId.ApparentPower.TypeId] = UnitTypeId.VoltAmperes,
        [SpecTypeId.Wattage.TypeId] = UnitTypeId.Watts,
        [SpecTypeId.ElectricalPower.TypeId] = UnitTypeId.Watts,
        [SpecTypeId.ElectricalFrequency.TypeId] = UnitTypeId.Hertz
    };

    public bool CanMap(CoercionContext context) {
        var isTargetElectrical = context.TargetDataType?.TypeId.Contains(".electrical:") == true;
        var canExtractDouble = Regexes.TryExtractDouble(context.SourceValue?.ToString() ?? string.Empty, out _);
        return isTargetElectrical && canExtractDouble;
    }

    public Result<FamilyParameter> Map(CoercionContext context) {
        var target = context.TargetDataType;
        var unit = context.SourceUnit ?? ExplicitUnits.GetValueOrDefault(target.TypeId);
        if (unit is null) return new MissingUnitException($"CoerceElectrical names no unit for {target.TypeId}; {MappingUnit.Hint(context.TargetParam)}");
        var currVal = context.SourceValue switch {
            double measured when context.SourceDataType is { } from && CoerceByStorageType.SharedUnit(from, target) is not null =>
                this.Bucket(UnitUtils.ConvertFromInternalUnits(measured, unit), context.TargetParam),
            string text => this.ExtractDouble(text, context.TargetParam),
            double raw => raw,
            int rawInt => rawInt,
            _ => throw new ArgumentException($"Unsupported source type {context.SourceDataType?.TypeId ?? "null"} for electrical coercion")
        };

        context.FamilyManager.Set(context.TargetParam, UnitUtils.ConvertToInternalUnits(currVal, unit));
        return context.TargetParam;
    }

    private double ExtractDouble(string sourceValue, FamilyParameter targetParam) => this.Bucket(Regexes.ExtractDouble(sourceValue), targetParam);

    private double Bucket(double value, FamilyParameter targetParam) {
        if (!targetParam.Definition.Name.Contains("Voltage", StringComparison.OrdinalIgnoreCase)) return value;

        if (value == 208) return 208;
        if (value is >= 225 and <= 245) return 240;
        if (value is >= 107 and <= 121) return 120;

        return value;
    }
}
