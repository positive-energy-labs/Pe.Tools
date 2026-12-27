namespace Pe.Revit.Parameters;

public static class ParameterUnitResolver {

    public static bool HasUnit(ForgeTypeId specTypeId) {
        if (!UnitUtils.IsMeasurableSpec(specTypeId))
            return false;
        var validUnits = UnitUtils.GetValidUnits(specTypeId);
        return validUnits.Count != 1 || validUnits[0] != UnitTypeId.General;
    }

    public static ForgeTypeId Resolve(string unit, ForgeTypeId specTypeId) {
        var requested = unit.Trim();
        var validUnits = UnitUtils.GetValidUnits(specTypeId);
        var matches = validUnits
            .Where(unitTypeId => MatchesUnit(requested, unitTypeId))
            .GroupBy(unitTypeId => unitTypeId.TypeId, StringComparer.OrdinalIgnoreCase)
            .Select(group => group.First())
            .ToList();

        if (matches.Count == 1)
            return matches[0];

        if (matches.Count > 1) {
            var factors = matches
                .Select(unitTypeId => UnitUtils.ConvertToInternalUnits(1.0, unitTypeId))
                .Distinct()
                .ToList();
            if (factors.Count == 1)
                return matches[0];
        }

        var vocabulary = string.Join("; ", validUnits.Select(DescribeUnit));
        throw new InvalidOperationException(matches.Count == 0
            ? $"Unit '{requested}' is not valid for this parameter's spec. Valid units: {vocabulary}"
            : $"Unit '{requested}' is ambiguous within this parameter's spec ({string.Join(", ", matches.Select(GetUnitLabel))}) and the candidates convert differently. Use a typeId or exact label. Valid units: {vocabulary}");
    }

    private static bool MatchesUnit(string requested, ForgeTypeId unitTypeId) {
        var typeId = unitTypeId.TypeId;
        if (string.Equals(requested, typeId, StringComparison.OrdinalIgnoreCase))
            return true;

        var versionless = typeId.Split('-')[0];
        if (string.Equals(requested, versionless, StringComparison.OrdinalIgnoreCase))
            return true;
        var colonIndex = versionless.LastIndexOf(':');
        if (colonIndex >= 0 &&
            string.Equals(requested, versionless[(colonIndex + 1)..], StringComparison.OrdinalIgnoreCase))
            return true;

        if (string.Equals(requested, GetStaticMemberName(typeof(UnitTypeId), unitTypeId), StringComparison.OrdinalIgnoreCase))
            return true;

        if (string.Equals(requested, GetUnitLabel(unitTypeId), StringComparison.OrdinalIgnoreCase))
            return true;

        return GetValidSymbols(unitTypeId)
            .Any(symbolTypeId => string.Equals(
                requested,
                GetSymbolLabel(symbolTypeId),
                StringComparison.OrdinalIgnoreCase));
    }

    private static string DescribeUnit(ForgeTypeId unitTypeId) {
        var label = GetUnitLabel(unitTypeId);
        var symbols = GetValidSymbols(unitTypeId)
            .Select(GetSymbolLabel)
            .Where(symbol => !string.IsNullOrWhiteSpace(symbol))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Take(3)
            .ToList();
        return symbols.Count == 0 ? label : $"{label} ({string.Join(", ", symbols)})";
    }

    public static IEnumerable<ForgeTypeId> GetValidSymbols(ForgeTypeId unitTypeId) {
        try {
            return FormatOptions.GetValidSymbols(unitTypeId);
        } catch {
            return [];
        }
    }

    public static string GetUnitLabel(ForgeTypeId unitTypeId) {
        try {
            var label = LabelUtils.GetLabelForUnit(unitTypeId);
            if (!string.IsNullOrWhiteSpace(label))
                return label;
        } catch {
        }

        return GetStaticMemberName(typeof(UnitTypeId), unitTypeId) ?? unitTypeId.TypeId;
    }

    public static string GetSymbolLabel(ForgeTypeId symbolTypeId) {
        try {
            var label = LabelUtils.GetLabelForSymbol(symbolTypeId);
            if (!string.IsNullOrWhiteSpace(label))
                return label;
        } catch {
        }

        return GetStaticMemberName(typeof(SymbolTypeId), symbolTypeId) ?? symbolTypeId.TypeId;
    }

    private static string? GetStaticMemberName(Type type, ForgeTypeId forgeTypeId) {
        foreach (var property in type.GetProperties(BindingFlags.Public | BindingFlags.Static)) {
            if (property.PropertyType != typeof(ForgeTypeId))
                continue;

            if (property.GetValue(null) is ForgeTypeId value &&
                string.Equals(value.TypeId, forgeTypeId.TypeId, StringComparison.OrdinalIgnoreCase))
                return property.Name;
        }

        return null;
    }
}
