using Pe.Shared.RevitData.Families;
using Pe.Revit.Extensions.FamDocument.SetValue;
using System.Globalization;
using Pe.Revit.Parameters;

namespace Pe.Revit.Extensions.FamDocument;

public static class FamilyDocumentSetValue {
    public static bool TrySetUnsetFormula(this FamilyDocument famDoc,
        FamilyParameter param,
        object value,
        out string? errorMessage) {
        try {
            if (value is string stringValue) value = ParseStringValue(famDoc, param, stringValue);

            var formula = ValueToFormulaString(famDoc, param, value);
            var success = famDoc.TrySetFormulaFast(param, formula, out errorMessage);
            if (!success) return false;
            return famDoc.TrySetFormulaFast(param, null, out errorMessage);
        } catch (Exception ex) {
            errorMessage = ex.ToStringDemystified();
            return false;
        }
    }

    private static object ParseStringValue(FamilyDocument famDoc, FamilyParameter param, string input) {
        var dataType = param.Definition.GetDataType();

        return param.StorageType switch {
            StorageType.String => input,
            StorageType.Integer => int.Parse(input, CultureInfo.InvariantCulture),
            StorageType.Double when UnitUtils.IsMeasurableSpec(dataType) =>
                UnitValueResolver.TryParse(famDoc.GetUnits(), dataType, input, out var parsed)
                    ? parsed
                    : double.Parse(input, CultureInfo.InvariantCulture),
            StorageType.Double => double.Parse(input, CultureInfo.InvariantCulture),
            _ => throw new InvalidOperationException(
                $"ParseStringValue not supported for parameter '{param.Definition.Name}' with StorageType.{param.StorageType}")
        };
    }

    private static string ValueToFormulaString(FamilyDocument famDoc, FamilyParameter param, object value) {
        var dataType = param.Definition.GetDataType();

        return param.StorageType switch {
            StorageType.String => $"\"{value}\"",
            StorageType.Integer => Convert.ToInt32(value).ToString(),
            StorageType.Double when UnitUtils.IsMeasurableSpec(dataType) =>
                FormatMeasuredValue(famDoc, dataType, Convert.ToDouble(value)),
            StorageType.Double => Convert.ToDouble(value).ToString(CultureInfo.InvariantCulture),
            _ => throw new InvalidOperationException(
                $"ValueToFormulaString not supported for parameter '{param.Definition.Name}' with StorageType.{param.StorageType}")
        };
    }

    private static string FormatMeasuredValue(FamilyDocument famDoc, ForgeTypeId dataType, double value) {
        if (dataType == SpecTypeId.Number) return value.ToString("R", CultureInfo.InvariantCulture);
        var units = famDoc.GetUnits();
        var unit = units.GetFormatOptions(dataType).GetUnitTypeId();
        if (!FormatOptions.IsValidAccuracy(unit, 1e-12))
            unit = UnitUtils.GetValidUnits(dataType).First(candidate => FormatOptions.IsValidAccuracy(candidate, 1e-12));
        using var format = new FormatOptions(unit) { Accuracy = 1e-12 };
        using var options = new FormatValueOptions { AppendUnitSymbol = true };
        options.SetFormatOptions(format);
        var formula = UnitFormatUtils.Format(units, dataType, value, true, options);
        if (!UnitValueResolver.TryParse(units, dataType, formula, out var parsed) || Math.Abs(parsed - value) > 1e-9)
            throw new InvalidOperationException($"Cannot represent {value:R} accurately as a formula literal for {dataType.TypeId}.");
        return formula;
    }

    public static IReadOnlyDictionary<string, string> DescribeSetValue(
        this FamilyDocument famDoc,
        FamilyParameter targetParam,
        FamilyParameter sourceParam,
        string strategyName = nameof(MappingStrategy.Strict)
    ) {
        var context = CoercionContext.FromParam(famDoc, sourceParam, targetParam);
        var strategyInstance = ParamCoercionStrategyRegistry.Get(strategyName);
        return DescribeContext(context, strategyName, strategyInstance.CanMap(context));
    }

    public static IReadOnlyDictionary<string, string> DescribeSetValue(
        this FamilyDocument famDoc,
        FamilyParameter targetParam,
        object? sourceValue,
        string strategyName = nameof(MappingStrategy.Strict)
    ) {
        var context = CoercionContext.FromValue(famDoc, sourceValue, targetParam);
        var strategyInstance = ValueCoercionStrategyRegistry.Get(strategyName);
        return DescribeContext(context, strategyName, strategyInstance.CanMap(context));
    }

    private static Dictionary<string, string> DescribeContext(
        CoercionContext context,
        string strategyName,
        bool canMap
    ) => new() {
        ["MappingStrategy"] = strategyName,
        ["CanMap"] = canMap.ToString(),
        ["SourceStorageType"] = context.SourceStorageType.ToString(),
        ["SourceDataType"] = context.SourceDataType?.TypeId ?? string.Empty,
        ["SourceValue"] = context.SourceValue?.ToString() ?? string.Empty,
        ["SourceValueType"] = context.SourceValue?.GetType().Name ?? string.Empty,
        ["SourceValueString"] = context.SourceValueString ?? string.Empty,
        ["TargetStorageType"] = context.TargetStorageType.ToString(),
        ["TargetDataType"] = context.TargetDataType.TypeId,
        ["TargetUnitType"] = context.TargetUnitType?.TypeId ?? string.Empty
    };

    public static FamilyParameter? SetValue(
        this FamilyDocument famDoc,
        FamilyParameter targetParam,
        FamilyParameter sourceParam,
        string strategyName = nameof(MappingStrategy.Strict),
        ForgeTypeId? sourceUnit = null
    ) {
        var context = CoercionContext.FromParam(famDoc, sourceParam, targetParam, sourceUnit);
        if (context.SourceValue == null) return null;

        var strategyInstance = ParamCoercionStrategyRegistry.Get(strategyName);


        if (!strategyInstance.CanMap(context)) {
            var targetDataType = targetParam.Definition.GetDataType();
            var dataTypeDisplay = targetDataType?.TypeId ?? "Unknown";
            throw new Exception(
                $"Cannot map '{sourceParam.Definition.Name}' to '{targetParam.Definition.Name}' ({dataTypeDisplay}) using strategy '{strategyName}'. " +
                $"SourceStorageType={context.SourceStorageType}, SourceDataType={context.SourceDataType?.TypeId ?? "null"}, " +
                $"SourceValue='{context.SourceValue}' (type={context.SourceValue?.GetType().Name ?? "null"})");
        }

        var (param, err) = strategyInstance.Map(context);
        if (err is not null) throw err;
        return param;
    }

    public static FamilyParameter? SetValue(
        this FamilyDocument famDoc,
        FamilyParameter targetParam,
        object? sourceValue,
        string strategyName = nameof(MappingStrategy.Strict)
    ) {
        var context = CoercionContext.FromValue(famDoc, sourceValue, targetParam);
        if (context.SourceValue == null) return null;

        var strategyInstance = ValueCoercionStrategyRegistry.Get(strategyName);

        if (!strategyInstance.CanMap(context)) {
            var targetDataType = targetParam.Definition.GetDataType();
            var dataTypeDisplay = targetDataType?.TypeId ?? "Unknown";
            throw new Exception(
                $"Cannot map value '{sourceValue}' to '{targetParam.Definition.Name}' ({dataTypeDisplay}) using strategy '{strategyName}'");
        }

        var (param, err) = strategyInstance.Map(context);
        if (err is not null) throw err;
        return param;
    }
}
