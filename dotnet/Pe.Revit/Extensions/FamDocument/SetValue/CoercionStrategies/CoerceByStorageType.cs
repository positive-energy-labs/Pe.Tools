using System.Globalization;
using Pe.Revit.Extensions.FamDocument.SetValue.Utils;
using Pe.Revit.Global;
using Pe.Revit.Parameters;

namespace Pe.Revit.Extensions.FamDocument.SetValue.CoercionStrategies;

public class CoerceByStorageType : ICoercionStrategy {
    public bool CanMap(CoercionContext context) {
        if (context.SourceStorageType == context.TargetStorageType)
            return true;

        return (context.SourceStorageType, context.TargetStorageType) switch {
            (StorageType.Integer, StorageType.String) => true,
            (StorageType.Integer, StorageType.Double) => true,
            (StorageType.Double, StorageType.String) => true,
            (StorageType.Double, StorageType.Integer) => context.SourceValue is double,
            (StorageType.String, StorageType.Integer) => CanParseStringToInteger(context),
            (StorageType.String, StorageType.Double) => CanParseStringToDouble(context),
            _ => false
        };
    }

    public Result<FamilyParameter> Map(CoercionContext context) {
        if (UnitRefusal(context) is { } refusal) return refusal;
        var sourceValueText = context.SourceValue?.ToString() ?? string.Empty;
        var convertedValue = (context.SourceStorageType, context.TargetStorageType) switch {
            (StorageType.Double, StorageType.Double) when context.SourceDataType is { } from && from != context.TargetDataType =>
                Bare(from) && context.SourceUnit is { } unit ? UnitUtils.ConvertToInternalUnits((double)context.SourceValue!, unit)
                    : UnitUtils.ConvertToInternalUnits(UnitUtils.ConvertFromInternalUnits((double)context.SourceValue!, SharedUnit(from, context.TargetDataType)!),
                        SharedUnit(from, context.TargetDataType)!),

            _ when context.SourceStorageType == context.TargetStorageType => context.SourceValue,

            (StorageType.Integer, StorageType.Double) => context.SourceDataType is null
                ? UnitUtils.ConvertToInternalUnits(context.SourceValue as int? ?? 0, context.TargetUnitType)
                : context.SourceUnit is { } declared && Dimensioned(context.TargetDataType)
                    ? UnitUtils.ConvertToInternalUnits(context.SourceValue as int? ?? 0, declared)
                    : context.SourceValue as int? ?? 0,

            (StorageType.Integer, StorageType.String) => sourceValueText,

            (StorageType.Double, StorageType.String) => context.SourceValueString ?? sourceValueText,

            // FOOTGUN: Revit formats display strings with units and separators. Rounding the raw double rounds lengths in feet.
            (StorageType.Double, StorageType.Integer) =>
                (int)Math.Round(context.SourceValue as double? ?? 0, MidpointRounding.AwayFromZero),

            (StorageType.String, StorageType.Integer) =>
                Regexes.TryExtractInteger(sourceValueText, out var integer)
                    ? integer
                    : TryParseNumberWord(sourceValueText, out var word) ? word : ParseStringToYesNo(sourceValueText),

            (StorageType.String, StorageType.Double) =>
                ParseStringToDouble(context),

            _ => throw new ArgumentException(
                $"Unsupported storage type conversion from {context.SourceStorageType} to {context.TargetStorageType}")
        };

        var fm = context.FamilyManager;
        var target = context.TargetParam;

        switch (convertedValue) {
        case double doubleValue:
            fm.Set(target, doubleValue);
            return target;
        case int intValue:
            fm.Set(target, intValue);
            return target;
        case string stringValue:
            fm.Set(target, stringValue);
            return target;
        case ElementId elementIdValue:
            fm.Set(target, elementIdValue);
            return target;
        default:
            return new ArgumentException($"Invalid type of value to set ({convertedValue?.GetType().Name ?? "null"})");
        }
    }

    private static ArgumentException? UnitRefusal(CoercionContext context) {
        if (context.SourceDataType is not { } from) return null;
        var to = context.TargetDataType;
        return (context.SourceStorageType, context.TargetStorageType) switch {
            (StorageType.Double, StorageType.Double) when from != to && Bare(from) && Dimensioned(to) => context.SourceUnit is null ? Missing(context) : null,
            (StorageType.Double, StorageType.Double) when from != to && SharedUnit(from, to) is null => new ArgumentException(
                $"{from.TypeId} and {to.TypeId} share no unit; a value is never copied raw across dimensions" +
                (to == SpecTypeId.Number ? " (declare CoerceMeasurableToNumber to read it in a fixed unit)" : "")),
            (StorageType.Integer, StorageType.Double) when Dimensioned(to) => context.SourceUnit is null ? Missing(context) : null,
            (StorageType.Double, StorageType.Integer) when Dimensioned(from) => new ArgumentException($"{from.TypeId} is measured in a unit an integer cannot name"),
            _ => null
        };
    }

    private static MissingUnitException Missing(CoercionContext context) =>
        new($"a bare number names no unit for {context.TargetDataType.TypeId}; {MappingUnit.Hint(context.TargetParam)}");

    private static bool Dimensioned(ForgeTypeId spec) => UnitUtils.IsMeasurableSpec(spec) && spec != SpecTypeId.Number;

    private static bool Bare(ForgeTypeId spec) => spec == SpecTypeId.Number || !UnitUtils.IsMeasurableSpec(spec);

    internal static ForgeTypeId? SharedUnit(ForgeTypeId from, ForgeTypeId to) {
        if (!UnitUtils.IsMeasurableSpec(from) || !UnitUtils.IsMeasurableSpec(to)) return null;
        var targetUnits = UnitUtils.GetValidUnits(to).Select(unit => unit.TypeId).ToHashSet(StringComparer.Ordinal);
        return UnitUtils.GetValidUnits(from).FirstOrDefault(unit => targetUnits.Contains(unit.TypeId));
    }

    internal static bool TryParseExplicitMeasure(ForgeTypeId spec, string text, out double value) {
        value = 0;
        if (string.IsNullOrWhiteSpace(text)) return false;
        var readings = new List<double>();
        foreach (var unit in UnitUtils.GetValidUnits(spec)) {
            Units under;
            try {
                under = new Units(UnitSystem.Metric);
                under.SetFormatOptions(spec, new FormatOptions(unit));
            } catch (Autodesk.Revit.Exceptions.ApplicationException) { continue; }
            if (!TryParseMeasured(under, spec, text, out var read)) return false;
            readings.Add(read);
            if (readings.Count == 2) break;
        }
        if (readings.Count == 0) return false;
        value = readings[0];
        return readings.Count == 1 || Math.Abs(readings[1] - value) <= 1e-9 * Math.Max(1d, Math.Abs(value));
    }

    private static bool CanParseStringToInteger(CoercionContext context) {
        var stringValue = context.SourceValue?.ToString();
        if (string.IsNullOrWhiteSpace(stringValue)) return false;

        if (stringValue is "Yes" or "No") return true;
        if (TryParseNumberWord(stringValue, out _)) return true;

        return Regexes.TryExtractInteger(stringValue, out _);
    }

    private static bool CanParseStringToDouble(CoercionContext context) {
        var stringValue = context.SourceValue?.ToString();

        var regexResult = Regexes.TryExtractDouble(stringValue, out _) &&
                          !string.IsNullOrWhiteSpace(stringValue);

        if (string.IsNullOrWhiteSpace(stringValue)) return false;

        var dataType = context.TargetDataType;

        // FOOTGUN: Revit reports SpecTypeId.Number as measurable but supplies no units, so unit parsing fails.
        var isNumberType = dataType?.TypeId == SpecTypeId.Number.TypeId;
        if (isNumberType)
            return regexResult || TryParseNumberWord(stringValue, out _);

        if (UnitUtils.IsMeasurableSpec(dataType)) {
            return TryParseMeasured(context.FamilyDocument.GetUnits(), dataType, stringValue, out _);
        }

        return regexResult;
    }

    private static double ParseStringToDouble(CoercionContext context) {
        var stringValue = context.SourceValue?.ToString() ?? string.Empty;
        var dataType = context.TargetDataType;

        if (dataType?.TypeId == SpecTypeId.Number.TypeId)
            return Regexes.TryExtractDouble(stringValue, out var number) ? number
                : TryParseNumberWord(stringValue, out var word) ? word
                : Regexes.ExtractDouble(stringValue);

        if (UnitUtils.IsMeasurableSpec(dataType) && context.SourceDataType is not null)
            return TryParseExplicitMeasure(dataType!, stringValue, out var named) ? named
                : context.SourceUnit is { } unit && double.TryParse(stringValue, NumberStyles.Float, CultureInfo.InvariantCulture, out var bare) ? UnitUtils.ConvertToInternalUnits(bare, unit)
                : throw new MissingUnitException($"'{stringValue}' names no unit for {dataType!.TypeId}; {MappingUnit.Hint(context.TargetParam)}");

        if (UnitUtils.IsMeasurableSpec(dataType)) {
            if (TryParseMeasured(context.FamilyDocument.GetUnits(), dataType, stringValue, out var parsed))
                return parsed;

            throw new ArgumentException(
                $"Failed to parse '{stringValue}' as {dataType!.ToLabel()} using Revit's UnitFormatUtils");
        }

        return Regexes.ExtractDouble(stringValue);
    }

    private static bool TryParseMeasured(Units units, ForgeTypeId spec, string text, out double value) =>
        UnitValueResolver.TryParse(units, spec, text, out value) || UnitValueResolver.TryParse(units, spec, NormalizeForUnitParsing(text), out value);

    private static readonly (string Word, int Value)[] NumberWords = [
        ("zero", 0), ("none", 0),
        ("single", 1), ("one", 1), ("mono", 1),
        ("double", 2), ("dual", 2), ("two", 2), ("twin", 2), ("bi", 2),
        ("triple", 3), ("three", 3), ("tri", 3),
        ("quad", 4), ("four", 4),
        ("five", 5), ("six", 6), ("seven", 7), ("eight", 8), ("nine", 9), ("ten", 10), ("eleven", 11), ("twelve", 12)
    ];

    internal static bool TryParseNumberWord(string text, out int value) {
        var word = text.Trim().ToLowerInvariant();
        foreach (var (candidate, number) in NumberWords.OrderByDescending(entry => entry.Word.Length)) {
            if (!word.StartsWith(candidate, StringComparison.Ordinal)) continue;
            if (word.Length > candidate.Length && char.IsLetter(word[candidate.Length])) continue;
            value = number;
            return true;
        }
        value = 0;
        return false;
    }

    private static int ParseStringToYesNo(string stringValue) {
        if (stringValue == "Yes") return 1;
        if (stringValue == "No") return 0;
        return 0;
    }

    private static string NormalizeForUnitParsing(string input) =>
        string.IsNullOrWhiteSpace(input)
            ? string.Empty
            : input.Replace(",", string.Empty).Trim();
}
