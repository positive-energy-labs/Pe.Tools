using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Pe.Shared.HostContracts.Protocol;
using Pe.Shared.HostContracts.SettingsStorage;
using Pe.Shared.RevitData;

namespace Pe.Shared.HostContracts.Bridge;

public static class BridgeProtocol {
    // 25: open ids come from the SDK bridge's sole document identity authority (SDK beta.202)
    // and the snapshot attests it with DocumentIdentity; a beta.200 payload's own mint is refused.
    // 27: requests address documents by SDK key, and replies attest the resolved key and fence.
    // 28: admission verifies the Host operation contract as well as bridge framing.
    public const int ContractVersion = 28;

    /// <summary>Snapshot marker: every listed open id is the SDK bridge's id for that lifetime.</summary>
    public const string DocumentIdentity = "sdk-open-v1";
}

[JsonConverter(typeof(StringEnumConverter))]
public enum BridgeFrameKind {
    Registration,
    RegistrationAck,
    StateSync,
    Request,
    Response,
    Event,
    Disconnect,
    Terminal
}

public sealed record BridgeDocumentLineageEvent(
    string LineageId, long Seq, string IncarnationId, string Kind, string FromKey, string ToKey,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Include)] DocumentOpenFence? FromFence,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Include)] DocumentOpenFence? ToFence
);

/// <summary>The SDK's live row, enriched with product home and native address metadata.</summary>
public sealed record BridgeDocumentSnapshot(
    string OpenId,
    string Title,
    string? Address,
    bool IsFamilyDocument,
    bool IsActive,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Include)] string? ProjectHome,
    string? Key = null,
    DocumentOpenFence? Fence = null,
    string? Kind = null,
    string? Persistence = null,
    string? Path = null,
    string? CentralPath = null,
    string? Window = null,
    bool? IsModified = null,
    long? ChangeRevision = null
);

public sealed record BridgeStateSnapshot(
    string RevitVersion,
    string RuntimeFramework,
    bool HasActiveDocument,
    string? ActiveDocumentTitle,
    string? ActiveDocumentKey,
    string? ActiveDocumentPath,
    bool ActiveDocumentIsFamilyDocument,
    bool ActiveDocumentIsWorkshared,
    bool ActiveDocumentIsModelInCloud,
    string? ActiveDocumentCloudProjectGuid,
    string? ActiveDocumentCloudModelGuid,
    string? ActiveDocumentCloudModelUrn,
    long ActiveDocumentObservedAtUnixMs,
    string? SharedParametersFilename,
    List<BridgeDocumentSnapshot> OpenDocuments,
    List<HostRuntimeAssemblyData> RuntimeAssemblies,
    // BridgeProtocol.DocumentIdentity only when every listed id was attested by the SDK authority; else null.
    string? DocumentIdentity,
    List<BridgeDocumentLineageEvent>? DocumentLineage = null
);

// Vocabulary: a SESSION is one Revit process incarnation; a CONNECTION is one WS attachment to it.
// The broker (TS host) derives the universal session id from hash(pid + processStartUtc); the
// optional fields below are selectors/metadata (lane, sdkSessionId, buildStamp), never identity.
//
// SdkSessionId is the id `pe-revit session list` prints for this session (SessionRow.id) — the
// name is QUALIFIED because the unqualified `sessionId` on this wire already means the BROKER's
// hash. It replaced `sandboxId` at SDK beta.121, which retired the sandbox noun everywhere and
// renamed the receipt field to `sessionId`. That is a wire rename, not an additive optional, and
// the version gate is exact-match — hence 19 -> 20.
public sealed record BridgeRegistrationRequest(
    int ContractVersion,
    int HostContractVersion,
    int ProcessId,
    BridgeStateSnapshot State,
    long? ProcessStartUtcUnixMs = null,
    string? SessionDescriptorPath = null,
    string? Lane = null,
    string? SdkSessionId = null,
    string? BuildStamp = null,
    string? SourceRoot = null,
    string? ServiceName = null,
    string? InstalledRoot = null,
    BridgeInFlightSnapshot? InFlight = null
);

public sealed record BridgeRegistrationAck(
    bool Accepted,
    string? ErrorMessage = null,
    string? SessionId = null
);

public sealed record BridgeStateSync(
    BridgeStateSnapshot State
);

public sealed record BridgeRequest(
    string RequestId,
    string OperationKey,
    string PayloadJson,
    string? DerivedCommand = null,
    string? TargetDocumentKey = null,
    DocumentOpenFence? TargetDocumentFence = null
);

public sealed record BridgeResponse(
    string RequestId,
    bool Ok,
    string? PayloadJson,
    string? ErrorMessage,
    int? StatusCode,
    List<ValidationIssue>? Issues,
    PerformanceMetrics Metrics,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Include)] string? ResolvedDocumentKey = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Include)] DocumentOpenFence? ResolvedFence = null,
    // The response's IEvidenced<T>.Evidence, apart from PayloadJson; null when the response type declares none.
    string? EvidenceJson = null,
    // Null only from a bridge that predates the scopes; the host reads that as unknown, never as none.
    Touched? Touched = null
);

public sealed record BridgeEvent(
    string EventName,
    string PayloadJson
);

public sealed record PerformanceMetrics(
    long RoundTripMs,
    long RevitExecutionMs,
    long SerializationMs,
    int RequestBytes,
    int ResponseBytes
);

public sealed record BridgeFrame(
    BridgeFrameKind Kind,
    BridgeRegistrationRequest? Registration = null,
    BridgeRegistrationAck? RegistrationAck = null,
    BridgeStateSync? StateSync = null,
    BridgeRequest? Request = null,
    BridgeResponse? Response = null,
    BridgeEvent? Event = null,
    string? DisconnectReason = null,
    BridgeTerminal? Terminal = null
);

// A terminal is created once; transport replay may deliver it more than once under the original request id.
public sealed record BridgeTerminal(
    string RequestId, string Outcome, long StartedAtUnixMs, long CompletedAtUnixMs, string? ReceiptId = null,
    // What the finished call did, restore outcome included. The payload and evidence are in the receipt's response file.
    Touched? Touched = null);
public sealed record BridgeInFlightRequest(string RequestId, string State, long StartedAtUnixMs);
public sealed record BridgeInFlightSnapshot(
    int ProcessId, long ProcessStartUtcUnixMs,
    List<BridgeInFlightRequest> Requests, List<BridgeTerminal> Terminals);
