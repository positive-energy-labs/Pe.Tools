using Pe.Shared.RevitData.Families;
using Pe.Revit.Parameters;

namespace Pe.Revit.FamilyFoundry.Reconcile;

public delegate bool UnitResolver(string parameter, PortableValue value, out double internalValue);

public static class UnitResolvers {
    public static bool Portable(string parameter, PortableValue portable, out double value) {
        var text = portable.Text;
        value = 0;
        if (portable.Kind == PortableValueKind.Measured) return false;
        if (PortableScalar.TryParse(text, out var s)) {
            value = s.Kind == PortableScalarKind.Length ? s.Feet : s.Value;
            return true;
        }
        var v = PortableValue.Parse(text);
        value = v.Number ?? 0;
        return v.Number.HasValue;
    }

    public static UnitResolver Revit(Document document) {
        var units = document.GetUnits();
        return (string parameter, PortableValue portable, out double value) => {
            var fp = document.FamilyManager.get_Parameter(parameter);
            if (fp is null) return Portable(parameter, portable, out value);
            if (fp.StorageType is StorageType.String or StorageType.ElementId) {
                value = 0;
                return false;
            }
            var spec = fp.Definition.GetDataType();
            if (spec == SpecTypeId.Number || !UnitUtils.IsMeasurableSpec(spec)) return Portable(parameter, portable, out value);
            if (portable.Kind != PortableValueKind.Measured) return UnitValueResolver.TryParse(units, spec, portable.Text, out value);
            try {
                value = UnitValueResolver.ToInternal(portable.Text, portable.Unit!, spec);
                return true;
            } catch (InvalidOperationException) {
                value = 0;
                return false;
            }
        };
    }
}
