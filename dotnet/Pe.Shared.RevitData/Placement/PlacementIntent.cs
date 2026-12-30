using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData.Placement;

public sealed class PlacementIntentException(string message) : InvalidOperationException(message);

public sealed record PlacementIntentPoint(double X, double Y, long? ElementId);

public sealed record PlacementIntentPath(double[][] Points, long? FromElementId, long? ToElementId);

public sealed record PlacementIntentTrunk(
    string DuctType,
    double WidthIn,
    double HeightIn,
    double ElevationFt,
    PlacementIntentPoint From,
    PlacementIntentPoint To,
    PlacementIntentPath? Path = null
);

public sealed record PlacementIntentKeepOut(string Name, double MinX, double MinY, double MaxX, double MaxY);

public sealed record PlacementIntentSpec(
    string Name,
    string? Level,
    string System,
    PlacementIntentTrunk Trunk,
    string BranchType,
    double? BranchSizeIn,
    IReadOnlyList<long> Terminals,
    bool Connect,
    double ClearanceIn,
    int MaxBends,
    double GridFt,
    IReadOnlyList<PlacementIntentKeepOut> KeepOut,
    IReadOnlyList<string> Warnings
);

public sealed record PlacementBuildPlan(PlacementBuildRequest Request, PlacementIntentSpec? Intent) {
    public static PlacementBuildPlan Of(PlacementBuildRequest request) =>
        new(request, request.IntentJson is null ? null : PlacementIntent.Decode(request.IntentJson));
}

public static class PlacementIntent {
    public static PlacementIntentSpec Decode(string json) {
        if (string.IsNullOrWhiteSpace(json))
            throw new PlacementIntentException("intent JSON is empty. Pass an intent JSON string; skill:@product/skills/place-mep-ducts shows its fields.");
        JObject root;
        try { root = JObject.Parse(json); }
        catch (JsonReaderException ex) { throw new PlacementIntentException($"intent JSON is not valid JSON: {ex.Message}"); }
        try { _ = JObject.Parse(json, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error }); }
        catch (JsonReaderException ex) { throw new PlacementIntentException($"{ex.Path} is given twice. Keep one."); }

        var warnings = new List<string>();
        Known(warnings, root, "intent", "name", "level", "system", "trunk", "branches", "constraints");

        if (Obj(root, "trunk", "intent.trunk") is not { } trunk)
            throw new PlacementIntentException("intent.trunk missing. Need: { ductType, size, elevationFt, from:[x,y], to:[x,y] } or { ductType, size, path:{ points:[[x,y,z],...] } }");
        Known(warnings, trunk, "trunk", "ductType", "size", "elevationFt", "from", "to", "path");

        var branches = Obj(root, "branches", "intent.branches");
        if (branches != null) Known(warnings, branches, "branches", "ductType", "sizeIn", "terminals", "connect");
        var constraints = Obj(root, "constraints", "intent.constraints");
        if (constraints != null) Known(warnings, constraints, "constraints", "clearanceIn", "maxBends", "gridFt", "keepOut");
        var path = ExactPath(trunk, branches, constraints, warnings);
        var terminals = Terminals(branches);
        var size = Str(trunk, "size", "trunk.size");
        var elevationFt = Num(trunk, "elevationFt", "trunk.elevationFt");
        var branchSizeIn = Num(branches, "sizeIn", "branches.sizeIn");
        RequireChosen(size, path == null && elevationFt == null, terminals.Count > 0 && branchSizeIn == null);
        var (width, height) = RectSize(size);

        return new PlacementIntentSpec(
            Name: Str(root, "name", "intent.name") ?? "unnamed",
            Level: Str(root, "level", "intent.level"),
            System: Str(root, "system", "intent.system") ?? "Supply Air",
            Trunk: new PlacementIntentTrunk(
                Str(trunk, "ductType", "trunk.ductType") ?? "Rectangular Duct: Mitered Elbows / Taps",
                width, height,
                elevationFt ?? double.NaN,
                path != null ? new(path.Points[0][0], path.Points[0][1], null) : Point(trunk, "from", warnings),
                path != null ? new(path.Points[^1][0], path.Points[^1][1], null) : Point(trunk, "to", warnings),
                path),
            BranchType: Str(branches, "ductType", "branches.ductType") ?? "Round Duct: Taps",
            BranchSizeIn: branchSizeIn,
            Terminals: terminals,
            Connect: Bool(branches, "connect", "branches.connect") ?? true,
            ClearanceIn: Num(constraints, "clearanceIn", "constraints.clearanceIn") ?? 2.0,
            MaxBends: (int)(Num(constraints, "maxBends", "constraints.maxBends") ?? 8),
            GridFt: Num(constraints, "gridFt", "constraints.gridFt") ?? 0.5,
            KeepOut: KeepOut(constraints, warnings),
            Warnings: warnings);
    }

    private const string SizeSource =
        "Pea does not choose a duct size. It comes from the person, or from a calculation you cite: "
        + "with a sourced airflow, route:reads.value read duct-loss.result gives the velocity and friction per 100 ft of a size you try, "
        + "and op:settings.tiers.read owner ducts shows whether the firm or project wrote a design friction or velocity limit to hold it against. "
        + "If the airflow or the limit is not written down, ask the person for the size.";

    private static void RequireChosen(string? size, bool elevation, bool branch) {
        var noTrunk = string.IsNullOrWhiteSpace(size);
        var missing = new List<string>();
        if (noTrunk) missing.Add("trunk.size (inches, \"WxH\")");
        if (branch) missing.Add("branches.sizeIn (round diameter, inches)");
        if (elevation) missing.Add("trunk.elevationFt (centerline feet above the level)");
        if (missing.Count == 0) return;
        var sources = new List<string>();
        if (noTrunk || branch) sources.Add(SizeSource);
        if (elevation) sources.Add(
            "Pea does not choose an elevation. It comes from the person, or from a height new DuctPlacer(doc, level).Scout() prints: "
            + "the existing duct centerline or an equipment connector. Say which.");
        throw new PlacementIntentException($"Missing {string.Join(", ", missing)}. {string.Join(" ", sources)}");
    }

    private static PlacementIntentPath? ExactPath(JObject trunk, JObject? branches, JObject? constraints, List<string> warnings) {
        if (Present(trunk, "path") is not { } value) return null;
        if (value is not JObject path)
            throw new PlacementIntentException("trunk.path must be { points:[[x,y,z], ...], from, to }.");
        Known(warnings, path, "trunk.path", "points", "from", "to");
        var replaced = new[] { (trunk, "trunk", "from"), (trunk, "trunk", "to"), (trunk, "trunk", "elevationFt"), (constraints, "constraints", "maxBends") }
            .Where(f => Present(f.Item1, f.Item3) != null).Select(f => $"{f.Item2}.{f.Item3}").ToList();
        if (Present(branches, "terminals") is not (null or JArray { Count: 0 })) replaced.Add("branches.terminals");
        if (replaced.Count > 0)
            throw new PlacementIntentException($"trunk.path is the whole route, placed exactly as given. Remove {string.Join(", ", replaced)}.");
        if (Present(path, "points") is not JArray { Count: >= 2 and <= 256 } raw)
            throw new PlacementIntentException("trunk.path.points must hold 2 to 256 points, each [x, y, z] in host feet.");
        var points = raw.Select((token, i) => token is JArray { Count: 3 } xyz && xyz.All(IsNumber)
                && xyz.Select(v => (double)v).ToArray() is var p && !p.Any(v => double.IsNaN(v) || double.IsInfinity(v))
            ? p : throw new PlacementIntentException($"trunk.path.points[{i}] must be [x, y, z] in host feet.")).ToArray();
        var z = points[0][2];
        var uneven = Array.FindIndex(points, p => Math.Abs(p[2] - z) > 1e-6);
        if (uneven >= 0)
            throw new PlacementIntentException(FormattableString.Invariant(
                $"This version routes at one elevation. trunk.path.points[0] is at {z} ft and points[{uneven}] is at {points[uneven][2]} ft."));
        foreach (var p in points) p[2] = z;
        if (points.Select(p => (p[0], p[1])).Distinct().Count() != points.Length)
            throw new PlacementIntentException("trunk.path.points visits the same point twice.");
        return new PlacementIntentPath(points, End("from"), End("to"));

        long? End(string name) => Present(path, name) switch {
            null => null,
            JValue { Value: long and > 0 and var id } => id,
            _ => throw new PlacementIntentException($"trunk.path.{name} must be a positive integer element id.")
        };
    }

    private static IReadOnlyList<long> Terminals(JObject? branches) {
        if (Field(branches, "terminals") is not { } token) return [];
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

    private static IReadOnlyList<PlacementIntentKeepOut> KeepOut(JObject? constraints, List<string> warnings) {
        if (Field(constraints, "keepOut") is not { } token) return [];
        if (token is not JArray array)
            throw new PlacementIntentException("constraints.keepOut must be an array of { name, min:[x,y], max:[x,y] }.");
        return array.Select((value, i) => {
            var where = $"constraints.keepOut[{i}]";
            if (value is not JObject box)
                throw new PlacementIntentException($"{where} must be {{ name, min:[x,y], max:[x,y] }}.");
            Known(warnings, box, where, "name", "min", "max");
            var (minX, minY) = Pair(box, "min", where);
            var (maxX, maxY) = Pair(box, "max", where);
            return new PlacementIntentKeepOut(Str(box, "name", where + ".name") ?? $"keepOut{i + 1}", minX, minY, maxX, maxY);
        }).ToList();
    }

    private static PlacementIntentPoint Point(JObject trunk, string name, List<string> warnings) {
        if (Field(trunk, name) is not { } value)
            throw new PlacementIntentException($"trunk.{name} missing. Use [x,y] in model feet or {{\"element\": <id>}}.");
        if (value is JArray) {
            var (x, y) = Pair(trunk, name, "trunk");
            return new PlacementIntentPoint(x, y, null);
        }
        if (value is JObject point && Field(point, "element") is { Type: JTokenType.Integer } id && id.Value<long>() > 0) {
            Known(warnings, point, $"trunk.{name}", "element");
            return new PlacementIntentPoint(0, 0, id.Value<long>());
        }
        throw new PlacementIntentException($"trunk.{name} must be [x,y] or {{\"element\": id}}.");
    }

    private static (double, double) Pair(JObject parent, string name, string where) =>
        Field(parent, name) is JArray { Count: 2 } xy && xy.All(IsNumber)
            ? (xy[0].Value<double>(), xy[1].Value<double>())
            : throw new PlacementIntentException($"{where}.{name} must be [x, y] in model feet.");

    public static (double WidthIn, double HeightIn) RectSize(string? size) {
        RequireChosen(size, elevation: false, branch: false);
        var parts = size!.ToLowerInvariant().Replace("\"", "").Split('x');
        if (parts.Length != 2
            || !double.TryParse(parts[0], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var w)
            || !double.TryParse(parts[1], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var h))
            throw new PlacementIntentException($"trunk size '{size}' unreadable. Use inches as \"WxH\", width first, from the person or a cited calculation.");
        return (w, h);
    }

    private static void Known(List<string> warnings, JObject obj, string where, params string[] known) =>
        warnings.AddRange(obj.Properties()
            .Where(p => !known.Contains(p.Name, StringComparer.OrdinalIgnoreCase))
            .Select(p => $"{where}.{p.Name}: unknown field ignored (known: {string.Join(",", known)})"));

    private static bool IsNumber(JToken value) => value.Type is JTokenType.Integer or JTokenType.Float;

    private static JToken? Field(JObject? obj, string name) {
        var same = obj?.Properties().Where(p => p.Name.Equals(name, StringComparison.OrdinalIgnoreCase)).ToArray() ?? [];
        return same.Length < 2 ? same.FirstOrDefault()?.Value
            : throw new PlacementIntentException($"{string.Join(" and ", same.Select(p => p.Path))} are the same field in different letter case. Keep one.");
    }

    private static JToken? Present(JObject? obj, string name) =>
        Field(obj, name) is { Type: not JTokenType.Null } value ? value : null;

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
