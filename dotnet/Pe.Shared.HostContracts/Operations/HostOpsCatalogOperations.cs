using Pe.Shared.HostContracts.Protocol;

namespace Pe.Shared.HostContracts.Operations;

/// <summary>
///     The runtime operation catalog op: which bridge ops this session binds, by key, and the host
///     contract it speaks. Schemas and metadata are the host's generated catalog (offline
///     `pe-dev ops-catalog`, the public-contract authority); the host joins these keys to it and
///     refuses a key it does not know. Generating schemas here cost a cold session about 3 s (P057).
/// </summary>
internal static class HostOpsCatalogOperations {
    [Op("host.ops.catalog", OpSubject.None, OpTouches.Metadata, Does = "List the key of every bridge operation this Revit session binds, with the host contract version it speaks.", Title = "Get Host Operations Catalog", Finds = ["operations", "catalog", "availability", "discovery"])]
    public static Task<HostOpsCatalogData> GetHostOpsCatalogAsync(
        NoRequest request,
        CancellationToken cancellationToken
    ) {
        var keys = OpRegistry.All
            .Select(op => op.Definition.Key)
            .OrderBy(key => key, StringComparer.Ordinal)
            .ToArray();
        return Task.FromResult(new HostOpsCatalogData(HostProtocol.ContractVersion, keys));
    }
}
