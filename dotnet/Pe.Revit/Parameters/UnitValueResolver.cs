using System.Globalization;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Parameters;

public static class UnitValueResolver {

    public static UnitValueResolveData Resolve(Document document, UnitValueResolveRequest request) {
        if (request.Items is { Count: > 0 } items)
            return new(true, null, null, null, items.Select(i => ResolveItem(document, i)).ToList());
        var spec = new ForgeTypeId(request.Spec);
        if (!UnitUtils.IsMeasurableSpec(spec))
            return new UnitValueResolveData(false, null, null, $"'{request.Spec}' is not a measurable spec.");

        ForgeTypeId unit;
        try { unit = ParameterUnitResolver.Resolve(request.Unit, spec); }
        catch (InvalidOperationException exception) { return new UnitValueResolveData(false, null, null, exception.Message); }

        var units = document.GetUnits();
        var current = units.GetFormatOptions(spec);
        if (current.GetUnitTypeId() != unit) {
            var next = new FormatOptions(unit) { UseDigitGrouping = current.UseDigitGrouping };
            units.SetFormatOptions(spec, next);
        }
        if (!TryParse(units, spec, request.Text, out var internalValue, out var message))
            return new UnitValueResolveData(false, null, null,
                string.IsNullOrWhiteSpace(message) ? $"Revit could not read '{request.Text}' as a value for this field." : message);

        var options = new FormatValueOptions();
        options.SetFormatOptions(new FormatOptions(unit));
        return new UnitValueResolveData(
            true,
            UnitUtils.ConvertFromInternalUnits(internalValue, unit),
            UnitFormatUtils.Format(units, spec, internalValue, false, options),
            null);
    }

    static UnitValueResolveResult ResolveItem(Document document, UnitValueResolveItem item) {
        try {
            var r = Resolve(document, new(item.Spec, item.Unit, item.Text));
            return new(r.Ok, r.Value, r.Text, r.Refusal);
        } catch (Exception ex) { return new(false, null, null, ex.Message); }
    }

    public static double ToInternal(string value, string unit, ForgeTypeId spec) {
        var unitTypeId = ParameterUnitResolver.Resolve(unit, spec);
        var text = UnitValueGrouping.TryStripThousandsCommas(value, dotDecimal: true, out var ungrouped)
            ? ungrouped
            : value;
        if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number))
            return UnitUtils.ConvertToInternalUnits(number, unitTypeId);
        var units = new Units(UnitSystem.Imperial);
        units.SetFormatOptions(spec, new FormatOptions(unitTypeId));
        return UnitFormatUtils.TryParse(units, spec, text, out var parsed, out var message)
            ? parsed
            : throw new InvalidOperationException($"Revit could not read '{value}' in {ParameterUnitResolver.GetUnitLabel(unitTypeId)}{(string.IsNullOrWhiteSpace(message) ? "" : $": {message}")}.");
    }

    public static bool TryParse(Units units, ForgeTypeId spec, string text, out double value) =>
        TryParse(units, spec, text, out value, out _);

    public static bool TryParse(Units units, ForgeTypeId spec, string text, out double value, out string? message) {
        if (TryParseDirect(units, spec, text, out value, out message)) return true;
        if (!UnitValueGrouping.TryStripThousandsCommas(text, units.DecimalSymbol == DecimalSymbol.Dot, out var ungrouped))
            return false;
        if (TryParseDirect(units, spec, ungrouped, out value, out var ungroupedMessage)) return true;
        if (string.IsNullOrWhiteSpace(message)) message = ungroupedMessage;
        return false;
    }

    private static bool TryParseDirect(Units units, ForgeTypeId spec, string text, out double value, out string? message) {
        if (UnitFormatUtils.TryParse(units, spec, text, out value, out message)) return true;
        if (spec == SpecTypeId.HvacTemperature && text.EndsWith(" F", StringComparison.Ordinal) &&
            double.TryParse(text[..^2], NumberStyles.Float, CultureInfo.InvariantCulture, out var fahrenheit)) {
            value = UnitUtils.ConvertToInternalUnits(fahrenheit, UnitTypeId.Fahrenheit);
            return true;
        }
        if (!PortableScalar.TryParse(text, out var literal)) return false;
        if (spec == SpecTypeId.Length && literal.Kind == PortableScalarKind.Length) {
            value = literal.Feet;
            return true;
        }
        if (spec == SpecTypeId.Angle && literal.Kind == PortableScalarKind.Angle) {
            value = UnitUtils.ConvertToInternalUnits(literal.Value, UnitTypeId.Degrees);
            return true;
        }
        return false;
    }
}
