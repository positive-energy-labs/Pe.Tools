using Pe.Shared.RevitData.Families;
using System.Globalization;

namespace Pe.Revit.FamilyFoundry.Capture;

public static class FamilyModelParameterProjection {
    public sealed record Result(
        Dictionary<string, FamilyModelParameter> Parameters,
        Dictionary<string, Dictionary<string, PortableValue>> Types,
        List<FamilyModelUnmodeledFact> Unmodeled,
        List<string> BuiltIns
    );

    public static Result Project(IEnumerable<FamilyParameterSnapshot> rows, IEnumerable<string> typeNames) {
        var parameters = new Dictionary<string, FamilyModelParameter>(StringComparer.Ordinal);
        var types = typeNames.ToDictionary(t => t, _ => new Dictionary<string, PortableValue>(StringComparer.Ordinal), StringComparer.Ordinal);
        var unmodeled = new List<FamilyModelUnmodeledFact>();
        var builtIns = new List<string>();

        foreach (var row in rows) {
            var d = row.Definition;
            var name = d.Identity.Name;
            if (d.Identity.BuiltInParameterId.HasValue) { builtIns.Add(name); continue; }
            if (name.StartsWith("FF_Internal_", StringComparison.Ordinal))
                continue;
            var shared = !string.IsNullOrWhiteSpace(d.Identity.SharedGuid);
            DataType? dataType = null;
            if (!shared) {
                if (d.DataTypeId != null && DataTypeConverter.TryParse(d.DataTypeId, out var token)) dataType = token;
                else if (d.DataTypeLabel != null && DataTypeConverter.TryParse(d.DataTypeLabel, out token)) dataType = token;
                else
                    unmodeled.Add(Fact(UnmodeledReason.KindNotInVocabulary, $"$.parameters.{name}.dataType",
                        ("dataTypeId", d.DataTypeId ?? ""), ("dataTypeLabel", d.DataTypeLabel ?? "")));
            }

            var formula = string.IsNullOrWhiteSpace(row.Formula) ? null : row.Formula;
            parameters[name] = new FamilyModelParameter {
                Shared = shared ? true : null,
                SharedGuid = shared ? Guid.Parse(d.Identity.SharedGuid!) : null,
                SharedSpecId = shared ? d.DataTypeId : null,
                SharedVisible = shared ? d.Visible : null,
                SharedUserModifiable = shared ? d.UserModifiable : null,
                DataType = dataType,
                PropertiesGroup = d.GroupTypeId,
                IsInstance = d.IsInstance,
                Tooltip = d.Description,
                Formula = formula
            };
            if (formula != null) continue;

            foreach (var (typeName, cells) in types) {
                if (!row.ValuesPerType.TryGetValue(typeName, out var text)) {
                    unmodeled.Add(Fact(UnmodeledReason.ParameterValueUnreadable, $"$.types.{typeName}.{name}"));
                    continue;
                }
                if (text == null) continue;
                cells[name] = PortableValue.Parse(Canonical(text));
            }
        }

        return new Result(parameters, types, unmodeled, builtIns);
    }

    public static string Canonical(string text) {
        var t = text.Trim();
        if (t.EndsWith("°", StringComparison.Ordinal) &&
            double.TryParse(t[..^1].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var degrees))
            return degrees.ToString("R", CultureInfo.InvariantCulture) + "deg";
        return t;
    }

    internal static FamilyModelUnmodeledFact Fact(UnmodeledReason reason, string path, params (string Key, string Value)[] facts) =>
        new() { Reason = reason, Path = path, Facts = facts.ToDictionary(f => f.Key, f => f.Value, StringComparer.Ordinal) };
}
