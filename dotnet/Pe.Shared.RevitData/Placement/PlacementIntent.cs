using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData.Placement;

/// <summary>An intent the placement owner refuses before any transaction opens.</summary>
public sealed class PlacementIntentException(string message) : InvalidOperationException(message);

/// <summary>The placement targets an intent names.</summary>
public sealed record PlacementIntentSpec(string System, IReadOnlyList<long> Terminals, bool Connect);

/// <summary>Placement intent decoding.</summary>
public static class PlacementIntent {
    /// <summary>The pre-transaction target reader as it stands at fc0963c65 (moved unchanged from
    /// <c>TK.TryInspectIntentTargets</c>): integer terminal tokens only, any other token skipped.</summary>
    public static PlacementIntentSpec Decode(string json) {
        if (string.IsNullOrWhiteSpace(json)) throw new PlacementIntentException("intent JSON is empty.");
        JObject root;
        try { root = JObject.Parse(json); }
        catch (JsonReaderException ex) { throw new PlacementIntentException($"intent JSON is not valid JSON: {ex.Message}"); }
        var system = root.TryGetValue("system", out var s) && s.Type == JTokenType.String ? s.Value<string>()! : "Supply Air";
        var terminals = new List<long>();
        var connect = true;
        if (root.TryGetValue("branches", out var branchesToken) && branchesToken is JObject br) {
            if (br.TryGetValue("connect", out var c) && c.Type == JTokenType.Boolean) connect = c.Value<bool>();
            if (br.TryGetValue("terminals", out var terminalsToken) && terminalsToken is JArray terms)
                foreach (var value in terms)
                    if (value.Type == JTokenType.Integer) terminals.Add(value.Value<long>());
        }
        return new PlacementIntentSpec(system, terminals, connect);
    }
}
