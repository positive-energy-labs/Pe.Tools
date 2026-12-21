using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData.Families;

public static class YesNoValue {
    public static bool TryParse(string? text, out bool value) {
        value = false;
        var t = text?.Trim();
        if (string.IsNullOrEmpty(t)) return false;
        if (t == "1" || t.Equals("yes", StringComparison.OrdinalIgnoreCase) || t.Equals("true", StringComparison.OrdinalIgnoreCase)) return value = true;
        return t == "0" || t.Equals("no", StringComparison.OrdinalIgnoreCase) || t.Equals("false", StringComparison.OrdinalIgnoreCase);
    }

    public static string Canonical(bool value) => value ? "Yes" : "No";

    public static void Canonicalize(JObject model) {
        if (model["parameters"] is not JObject parameters) return;
        var yesNo = new HashSet<string>(parameters.Properties().Where(p => p.Value is JObject spec && IsYesNo(spec)).Select(p => p.Name), StringComparer.Ordinal);
        if (yesNo.Count == 0) return;
        foreach (var name in yesNo)
            if (parameters[name] is JObject spec && Read(spec["value"]) is { } value) spec["value"] = value;
        foreach (var row in (model["types"] as JObject)?.Properties().Select(p => p.Value).OfType<JObject>() ?? [])
            foreach (var name in yesNo)
                if (Read(row[name]) is { } value) row[name] = value;
    }

    private static bool IsYesNo(JObject spec) =>
        new[] { spec["dataType"], spec["sharedSpecId"] }.Any(token =>
            token?.Type == JTokenType.String && DataTypeConverter.TryParse((string)token!, out var dataType) && dataType == DataType.YesNo);

    private static string? Read(JToken? token) =>
        token is JValue { Type: JTokenType.String or JTokenType.Integer or JTokenType.Boolean } v && TryParse(v.ToString(), out var value) ? Canonical(value) : null;
}
