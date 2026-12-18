using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData.Placement;

/// <summary>An intent the placement owner refuses before any transaction opens.</summary>
public sealed class PlacementIntentException(string message) : InvalidOperationException(message);

/// <summary>A trunk end: model-feet plan coordinates, or an element whose location Revit resolves.</summary>
public sealed record PlacementIntentPoint(double X, double Y, long? ElementId);

/// <summary>The trunk run the intent asks for. Sizes in inches, elevation in feet above the level.</summary>
public sealed record PlacementIntentTrunk(
    string DuctType,
    double WidthIn,
    double HeightIn,
    double ElevationFt,
    PlacementIntentPoint From,
    PlacementIntentPoint To
);

/// <summary>A plan rectangle the route must avoid, model feet.</summary>
public sealed record PlacementIntentKeepOut(string Name, double MinX, double MinY, double MaxX, double MaxY);

/// <summary>
///     One placement intent, decoded once before any transaction. The terminals here are the exact set the live
///     recheck compares with <c>ExpectedTerminalIds</c> and the set Solve, rollback accounting and conversion read:
///     no other reader of the intent JSON exists.
/// </summary>
public sealed record PlacementIntentSpec(
    string Name,
    string? Level,
    string System,
    PlacementIntentTrunk Trunk,
    string BranchType,
    double BranchSizeIn,
    IReadOnlyList<long> Terminals,
    bool Connect,
    double ClearanceIn,
    int MaxBends,
    double GridFt,
    IReadOnlyList<PlacementIntentKeepOut> KeepOut,
    IReadOnlyList<string> Warnings
);

/// <summary>A build request with its intent decoded once: what every pre-transaction check and the write read.</summary>
public sealed record PlacementBuildPlan(PlacementBuildRequest Request, PlacementIntentSpec? Intent) {
    /// <summary>Decodes the request's intent, or refuses it (<see cref="PlacementIntentException" />).</summary>
    public static PlacementBuildPlan Of(PlacementBuildRequest request) =>
        new(request, string.IsNullOrWhiteSpace(request.IntentJson) ? null : PlacementIntent.Decode(request.IntentJson!));
}

/// <summary>
///     The one placement intent decoder. Strict on values (a present field of the wrong type refuses, never falls back
///     to a default), loose on names (an unknown field warns). Schema: <c>{ name, level, system, trunk: { ductType,
///     size: "WxH" inches, elevationFt, from, to }, branches: { ductType, sizeIn, terminals: [id], connect },
///     constraints: { clearanceIn, maxBends, gridFt, keepOut: [{ name, min: [x,y], max: [x,y] }] } }</c>.
/// </summary>
public static class PlacementIntent {
    public static PlacementIntentSpec Decode(string json) {
        if (string.IsNullOrWhiteSpace(json))
            throw new PlacementIntentException("intent JSON is empty. Pass an intent JSON string (schema: see INTENT.md).");
        JObject root;
        try { root = JObject.Parse(json); }
        catch (JsonReaderException ex) { throw new PlacementIntentException($"intent JSON is not valid JSON: {ex.Message}"); }

        var warnings = new List<string>();
        Known(warnings, root, "intent", "name", "level", "system", "trunk", "branches", "constraints");

        if (Obj(root, "trunk", "intent.trunk") is not { } trunk)
            throw new PlacementIntentException("intent.trunk missing. Need: { ductType, size, elevationFt, from:[x,y], to:[x,y] }");
        Known(warnings, trunk, "trunk", "ductType", "size", "elevationFt", "from", "to");
        var (width, height) = RectSize(Str(trunk, "size", "trunk.size") ?? "12x8");

        var branches = Obj(root, "branches", "intent.branches");
        if (branches != null) Known(warnings, branches, "branches", "ductType", "sizeIn", "terminals", "connect");
        var constraints = Obj(root, "constraints", "intent.constraints");
        if (constraints != null) Known(warnings, constraints, "constraints", "clearanceIn", "maxBends", "gridFt", "keepOut");

        return new PlacementIntentSpec(
            Name: Str(root, "name", "intent.name") ?? "unnamed",
            Level: Str(root, "level", "intent.level"),
            System: Str(root, "system", "intent.system") ?? "Supply Air",
            Trunk: new PlacementIntentTrunk(
                Str(trunk, "ductType", "trunk.ductType") ?? "Rectangular Duct: Mitered Elbows / Taps",
                width, height,
                Num(trunk, "elevationFt", "trunk.elevationFt") ?? 9.0,
                Point(trunk, "from"),
                Point(trunk, "to")),
            BranchType: Str(branches, "ductType", "branches.ductType") ?? "Round Duct: Taps",
            BranchSizeIn: Num(branches, "sizeIn", "branches.sizeIn") ?? 8.0,
            Terminals: Terminals(branches),
            Connect: Bool(branches, "connect", "branches.connect") ?? true,
            ClearanceIn: Num(constraints, "clearanceIn", "constraints.clearanceIn") ?? 2.0,
            MaxBends: (int)(Num(constraints, "maxBends", "constraints.maxBends") ?? 8),
            GridFt: Num(constraints, "gridFt", "constraints.gridFt") ?? 0.5,
            KeepOut: KeepOut(constraints),
            Warnings: warnings);
    }

    // Each terminal is a positive integer element id, named once: any other token refuses the whole intent, so the
    // set compared before the transaction is the set solved, rolled back and converted (own-cut-astra-terminal-set).
    private static IReadOnlyList<long> Terminals(JObject? branches) {
        if (branches == null || !branches.TryGetValue("terminals", out var token)) return [];
        if (token is not JArray array)
            throw new PlacementIntentException($"branches.terminals must be an array of terminal element ids (got {token.ToString(Formatting.None)}).");
        var terminals = new List<long>(array.Count);
        for (var i = 0; i < array.Count; i++) {
            var value = array[i];
            if (value.Type != JTokenType.Integer || value.Value<long>() <= 0)
                throw new PlacementIntentException($"branches.terminals[{i}] must be a positive integer element id (got {value.ToString(Formatting.None)}).");
            var id = value.Value<long>();
            if (terminals.Contains(id))
                throw new PlacementIntentException($"branches.terminals[{i}] names terminal {id} twice.");
            terminals.Add(id);
        }
        return terminals;
    }

    private static IReadOnlyList<PlacementIntentKeepOut> KeepOut(JObject? constraints) {
        if (constraints == null || !constraints.TryGetValue("keepOut", out var token)) return [];
        if (token is not JArray array)
            throw new PlacementIntentException("constraints.keepOut must be an array of { name, min:[x,y], max:[x,y] }.");
        return array.Select((value, i) => {
            var where = $"constraints.keepOut[{i}]";
            if (value is not JObject box)
                throw new PlacementIntentException($"{where} must be {{ name, min:[x,y], max:[x,y] }}.");
            var (minX, minY) = Pair(box, "min", where);
            var (maxX, maxY) = Pair(box, "max", where);
            return new PlacementIntentKeepOut(Str(box, "name", where + ".name") ?? $"keepOut{i + 1}", minX, minY, maxX, maxY);
        }).ToList();
    }

    private static PlacementIntentPoint Point(JObject trunk, string name) {
        if (!trunk.TryGetValue(name, out var value))
            throw new PlacementIntentException($"trunk.{name} missing. Use [x,y] in model feet or {{\"element\": <id>}}.");
        if (value is JArray) {
            var (x, y) = Pair(trunk, name, "trunk");
            return new PlacementIntentPoint(x, y, null);
        }
        if (value is JObject point && point.TryGetValue("element", out var id) && id.Type == JTokenType.Integer && id.Value<long>() > 0)
            return new PlacementIntentPoint(0, 0, id.Value<long>());
        throw new PlacementIntentException($"trunk.{name} must be [x,y] or {{\"element\": id}}.");
    }

    private static (double, double) Pair(JObject parent, string name, string where) =>
        parent.TryGetValue(name, out var value) && value is JArray { Count: 2 } xy && xy.All(IsNumber)
            ? (xy[0].Value<double>(), xy[1].Value<double>())
            : throw new PlacementIntentException($"{where}.{name} must be [x, y] in model feet.");

    private static (double, double) RectSize(string size) {
        var parts = size.ToLowerInvariant().Replace("\"", "").Split('x');
        if (parts.Length != 2
            || !double.TryParse(parts[0], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var w)
            || !double.TryParse(parts[1], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var h))
            throw new PlacementIntentException($"trunk.size '{size}' unreadable. Use inches as \"WxH\", e.g. \"12x8\".");
        return (w, h);
    }

    private static void Known(List<string> warnings, JObject obj, string where, params string[] known) =>
        warnings.AddRange(obj.Properties()
            .Where(p => !known.Contains(p.Name, StringComparer.OrdinalIgnoreCase))
            .Select(p => $"{where}.{p.Name}: unknown field ignored (known: {string.Join(",", known)})"));

    private static bool IsNumber(JToken value) => value.Type is JTokenType.Integer or JTokenType.Float;

    private static JToken? Present(JObject? obj, string name) =>
        obj != null && obj.TryGetValue(name, out var value) && value.Type != JTokenType.Null ? value : null;

    private static JObject? Obj(JObject? obj, string name, string where) => Present(obj, name) switch {
        null => null,
        JObject value => value,
        _ => throw new PlacementIntentException($"{where} must be an object.")
    };

    private static string? Str(JObject? obj, string name, string where) => Present(obj, name) switch {
        null => null,
        { Type: JTokenType.String } value => value.Value<string>(),
        _ => throw new PlacementIntentException($"{where} must be a string.")
    };

    private static double? Num(JObject? obj, string name, string where) => Present(obj, name) switch {
        null => null,
        { } value when IsNumber(value) => value.Value<double>(),
        _ => throw new PlacementIntentException($"{where} must be a number.")
    };

    private static bool? Bool(JObject? obj, string name, string where) => Present(obj, name) switch {
        null => null,
        { Type: JTokenType.Boolean } value => value.Value<bool>(),
        _ => throw new PlacementIntentException($"{where} must be true or false.")
    };
}
