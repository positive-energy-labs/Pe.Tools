using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.HostContracts.Protocol;

public static class SettingsHostEventNames {
    public const string DocumentChanged = "document-changed";
}

public static class HttpRoutes {
    public const string Bridge = "/api/bridge";
}

public static class HostProtocol {
    // 36: loaded-families matrix reshaped to FamilySnapshotRecord (canonical family record language)
    // 37: schedule query rows gain optional cell bindings (write surface: includeBindings projection)
    // 38: revit.apply.parameter-values op (redeem binding handles) + element-detail parameter editability
    // 39: parameter-values unit-aware conversion (value + unit canonical; bare numerals on
    //     measurable doubles rejected as ambiguous; parsedDisplay round-trip echo)
    // 40: model-owned parameter-link detail/apply operations and shared profile language
    // 41: parameter-values wet edits require exact parameterId + expected ParameterTarget evidence (dry run
    //     returns it as current); stale/missing evidence, admission groups and aliases judged by ParameterEditPlan
    // 42: family.editor.apply deleted; family writes are FamilyPatch plan/apply
    // 43: revit.context.view-image response gains imageUrl (/view-image/<imageSha256>.png, null iff no registration)
    // 44: family.editor.snapshot deleted; family reads are family.capture
    // 45: family.editor.open renamed family.open (same request/response shape: FamilyOpenRequest/FamilyOpenData)
    // 46: families.plan takes familyNames (not familyIds); a plan entry's familyId is nullable (a refused name);
    //     families.apply takes familyNames {planned id: name} and refuses a family reloaded since the plan; receipt familyName non-null
    // 47: TakeoffRegionFacts gains ownerCrop (nullable RevitCropCoverage: Inside | Crossing | Outside)
    // 48: ParameterValueEditResult and ScheduleCellEditResult gain code and causeCode (nullable closed EditRefusalCode)
    // 49: RevitViewImageRegistrationRefusal gains CropOutsideImage
    // 50: HostOpsCatalogEntry gains Actor ("human" | "any")
    // 51: family draft sources may omit pod context; run receipts may have no pod; Family Foundry changes carry before/after
    // 52: DocumentInvalidationEvent names the documents that changed since the last publish.
    // 53: ScheduleCellBinding gains DisplayUnit (MeasuredDisplayUnit: spec, unit typeId, label, symbol);
    //     new read-only op revit.resolve.unit-value parses typed text against a document's units
    // 54: FamilyParameterSnapshot gains DisplayUnit (the project's unit for the parameter's spec) and
    //     FamilyCaptureData gains ParameterUnits (the open family document's own units, by parameter)
    // 55: revit.context.view-image imageUrl names /captures/<imageSha256>.png; /view-image is gone
    // 56: seeing answers disclose lens and counted hidden categories; show-elements target ids are hiddenElementIds.
    // 57: invalidation names document keys and temporary document operations use exact fences.
    // 58: host.ops.catalog answers { hostContractVersion, keys }; the host's generated catalog owns every row.
    public const int ContractVersion = 58;
}

[JsonConverter(typeof(StringEnumConverter))]
public enum DocumentInvalidationReason {
    Opened,
    Closed,
    Changed
}

[JsonConverter(typeof(StringEnumConverter))]
public record HostProbeData(
    string RuntimeIdentity,
    int HostContractVersion,
    int BridgeContractVersion,
    string BridgePath,
    bool BridgeIsConnected,
    string? DisconnectReason
);

public record HostRuntimeAssemblyData(
    string Name,
    string? Version,
    string? InformationalVersion,
    string? Location,
    string ModuleVersionId
);

public record DocumentInvalidationEvent(
    DocumentInvalidationReason Reason,
    string? DocumentTitle,
    string? DocumentKey,
    string? DocumentPath,
    bool DocumentIsFamilyDocument,
    bool DocumentIsWorkshared,
    bool DocumentIsModelInCloud,
    string? DocumentCloudProjectGuid,
    string? DocumentCloudModelGuid,
    string? DocumentCloudModelUrn,
    bool HasActiveDocument,
    int OpenDocumentCount,
    long DocumentObservedAtUnixMs,
    /// <summary>
    ///     The documents that changed since the last publish, by open id (the same id a
    ///     <c>BridgeDocumentSnapshot.OpenId</c> carries). Empty for Opened/Closed and for a
    ///     republish that no edit caused.
    /// </summary>
    IReadOnlyList<string> ChangedDocumentKeys,
    string? RevitVersion = null
);
