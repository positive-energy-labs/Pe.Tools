using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Operations;
using System.Runtime.Serialization;

namespace Pe.Shared.HostContracts.Run;

[JsonConverter(typeof(StringEnumConverter))]
public enum FindUiActionKind {
    [EnumMember(Value = "focus-return")] FocusReturn,
    [EnumMember(Value = "navigate")] Navigate,
    [EnumMember(Value = "handoff")] Handoff
}

public sealed record FindUiNavigateArgs(
    long? ViewId = null,
    IReadOnlyList<long>? ElementIds = null
);

public sealed record FindUiHandoffArgs(
    string CommandId
);

public sealed record FindUiRequest(
    FindUiActionKind Action,
    Guid RequestId,
    string? ExpectedOpenId,
    bool CloseOnAdmit = true,
    FindUiNavigateArgs? Navigate = null,
    FindUiHandoffArgs? Handoff = null
);

public sealed record FindUiReply(
    bool Ok,
    string Verdict,
    string? Code = null,
    string? Detail = null,
    string? ResultJson = null
) {
    public static FindUiReply Succeeded(string? resultJson = null) =>
        new(true, "ok", null, null, resultJson);

    public static FindUiReply Refused(string code, string detail) =>
        new(false, "refused", code, detail, null);

    public static FindUiReply Failed(string code, string detail) =>
        new(false, "failed", code, detail, null);

    public static FindUiReply Cancelled(string detail) =>
        new(false, "cancelled", "Cancelled", detail, null);
}

public static class FindUiMessageParser {
    public const string MessageKind = "pe.find.ui";
    public const string ResultKind = "pe.find.ui.result";
    private const long MaxSafeInteger = 9007199254740991L;

    public static (FindUiRequest? Request, FindUiReply? Refusal) Parse(
        string messageJson,
        string? expectedOpenId
    ) {
        if (string.IsNullOrWhiteSpace(messageJson))
            return (null, FindUiReply.Refused("InvalidRequest", "One Find UI message is empty."));

        JObject obj;
        try {
            if (JToken.Parse(messageJson) is not JObject parsed)
                return (null, FindUiReply.Refused("InvalidRequest", "One Find UI message must be a JSON object."));
            obj = parsed;
        } catch (JsonException ex) {
            return (null, FindUiReply.Refused("InvalidRequest", $"Malformed One Find UI message: {ex.Message}"));
        }

        var kind = obj.Value<string>("kind");
        if (!string.Equals(kind, MessageKind, StringComparison.Ordinal))
            return (null, FindUiReply.Refused("UnsupportedMessageKind", $"Expected message kind '{MessageKind}'."));

        var idRaw = obj.Value<string>("id");
        if (string.IsNullOrWhiteSpace(idRaw) || !Guid.TryParseExact(idRaw, "D", out var requestId))
            return (null, FindUiReply.Refused("InvalidRequest", "One Find UI message requires a hyphenated GUID 'id'."));

        var actionRaw = obj.Value<string>("action")?.Trim().ToLowerInvariant();
        var closeOnAdmit = obj.Value<bool?>("closeOnAdmit") ?? true;

        switch (actionRaw) {
            case "focus-return":
                return (new FindUiRequest(FindUiActionKind.FocusReturn, requestId, expectedOpenId, closeOnAdmit), null);

            case "navigate": {
                var navObj = obj["navigate"] as JObject ?? obj["args"] as JObject;
                if (navObj is null)
                    return (null, FindUiReply.Refused("InvalidRequest", "Navigate requires 'navigate' arguments with a viewId or elementIds."));
                var viewId = navObj["viewId"] is JValue { Type: JTokenType.Integer } v ? v.Value<long>() : (long?)null;
                IReadOnlyList<long>? elementIds = null;
                if (navObj["elementIds"] is JArray arr) {
                    var list = new List<long>(arr.Count);
                    foreach (var item in arr) {
                        if (item is not JValue { Type: JTokenType.Integer } elemVal)
                            return (null, FindUiReply.Refused("InvalidRequest", "Element IDs must be positive safe integers."));
                        list.Add(elemVal.Value<long>());
                    }
                    elementIds = list;
                }
                if (viewId is null && elementIds is not { Count: > 0 })
                    return (null, FindUiReply.Refused("InvalidRequest", "Specify a viewId or at least one elementId."));
                if (viewId is <= 0 or > MaxSafeInteger || elementIds?.Any(id => id is <= 0 or > MaxSafeInteger) == true)
                    return (null, FindUiReply.Refused("InvalidRequest", "View and element IDs must be positive safe integers."));
                return (new FindUiRequest(FindUiActionKind.Navigate, requestId, expectedOpenId, closeOnAdmit, new FindUiNavigateArgs(viewId, elementIds)), null);
            }

            case "handoff": {
                var handoffObj = obj["handoff"] as JObject ?? obj["args"] as JObject;
                var commandId = handoffObj?.Value<string>("commandId")?.Trim();
                if (string.IsNullOrWhiteSpace(commandId))
                    return (null, FindUiReply.Refused("InvalidRequest", "Handoff requires a non-empty 'commandId'."));
                return (new FindUiRequest(FindUiActionKind.Handoff, requestId, expectedOpenId, closeOnAdmit, Handoff: new FindUiHandoffArgs(commandId!)), null);
            }

            default:
                return (null, FindUiReply.Refused(
                    "UnsupportedFindUiAction",
                    "The One Find native port accepts only 'focus-return', 'navigate', and 'handoff' UI effects."
                ));
        }
    }
}
