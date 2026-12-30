using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using System.Runtime.Serialization;

namespace Pe.Shared.HostContracts.Run;

[JsonConverter(typeof(StringEnumConverter))]
public enum FindUiActionKind { [EnumMember(Value = "focus-return")] FocusReturn, [EnumMember(Value = "navigate")] Navigate, [EnumMember(Value = "handoff")] Handoff }
public sealed record FindUiNavigateArgs(long? ViewId = null, IReadOnlyList<long>? ElementIds = null);
public sealed record FindUiHandoffArgs(string CommandId);
public sealed record FindUiRequest(FindUiActionKind Action, Guid RequestId, string? ExpectedOpenId, bool CloseOnAdmit = true, FindUiNavigateArgs? Navigate = null, FindUiHandoffArgs? Handoff = null);

public sealed record FindUiReply(bool Ok, string Verdict, string? Code = null, string? Detail = null, string? ResultJson = null) {
    public static FindUiReply Succeeded(string? resultJson = null) => new(true, "ok", null, null, resultJson);
    public static FindUiReply Refused(string code, string detail) => new(false, "refused", code, detail, null);
    public static FindUiReply Failed(string code, string detail) => new(false, "failed", code, detail, null);
    public static FindUiReply Cancelled(string detail) => new(false, "cancelled", "Cancelled", detail, null);
}

public static class FindUiMessageParser {
    public const string MessageKind = "pe.find.ui";
    public const string ResultKind = "pe.find.ui.result";
    private const long MaxSafeInt = 9007199254740991L;

    public static (FindUiRequest? Request, FindUiReply? Refusal) Parse(string messageJson, string? expectedOpenId) {
        JObject obj;
        try {
            if (string.IsNullOrWhiteSpace(messageJson) || JToken.Parse(messageJson) is not JObject parsed)
                return (null, FindUiReply.Refused("InvalidRequest", "One Find UI message must be a JSON object."));
            obj = parsed;
        } catch (JsonException ex) { return (null, FindUiReply.Refused("InvalidRequest", $"Malformed One Find UI message: {ex.Message}")); }

        if (!string.Equals(obj.Value<string>("kind"), MessageKind, StringComparison.Ordinal))
            return (null, FindUiReply.Refused("UnsupportedMessageKind", $"Expected message kind '{MessageKind}'."));
        if (!Guid.TryParseExact(obj.Value<string>("id"), "D", out var id))
            return (null, FindUiReply.Refused("InvalidRequest", "One Find UI message requires a hyphenated GUID 'id'."));

        var close = obj.Value<bool?>("closeOnAdmit") ?? true;
        return (obj.Value<string>("action")?.Trim().ToLowerInvariant()) switch {
            "focus-return" => (new(FindUiActionKind.FocusReturn, id, expectedOpenId, close), null),
            "navigate" => ParseNavigate(obj["navigate"] as JObject ?? obj["args"] as JObject, id, expectedOpenId, close),
            "handoff" => (obj["handoff"] as JObject ?? obj["args"] as JObject)?.Value<string>("commandId")?.Trim() is { Length: > 0 } cmd
                ? (new(FindUiActionKind.Handoff, id, expectedOpenId, close, Handoff: new(cmd)), null)
                : (null, FindUiReply.Refused("InvalidRequest", "Handoff requires a non-empty 'commandId'.")),
            _ => (null, FindUiReply.Refused("UnsupportedFindUiAction", "One Find native port accepts only 'focus-return', 'navigate', and 'handoff'."))
        };
    }

    private static (FindUiRequest?, FindUiReply?) ParseNavigate(JObject? nav, Guid id, string? openId, bool close) {
        if (nav is null) return (null, FindUiReply.Refused("InvalidRequest", "Navigate requires 'navigate' arguments."));
        var viewId = nav["viewId"] is JValue { Type: JTokenType.Integer } v ? v.Value<long>() : (long?)null;
        long[]? ids = nav["elementIds"] is JArray arr ? (arr.All(i => i is JValue { Type: JTokenType.Integer }) ? arr.Select(i => i.Value<long>()).ToArray() : [-1L]) : null;
        if (viewId is null && ids is not { Length: > 0 }) return (null, FindUiReply.Refused("InvalidRequest", "Specify a viewId or at least one elementId."));
        if (viewId is <= 0 or > MaxSafeInt || ids?.Any(x => x is <= 0 or > MaxSafeInt) == true) return (null, FindUiReply.Refused("InvalidRequest", "View and element IDs must be positive safe integers."));
        return (new(FindUiActionKind.Navigate, id, openId, close, new(viewId, ids)), null);
    }
}
