using Pe.Shared.HostContracts.Protocol;

namespace Pe.Shared.HostContracts.Operations;

internal static class HostOpsCatalogOperations {
    [Op("host.ops.catalog", OpSubject.None, OpTouches.Metadata, Does = "List the key of every bridge operation this Revit session binds, with the host contract version it speaks.", Title = "Get Host Operations Catalog", Finds = ["operations", "catalog", "availability", "discovery"])]
    public static Task<HostOpsCatalogData> GetHostOpsCatalogAsync(
        NoRequest request,
        CancellationToken cancellationToken
    ) {
        var keys = OpRegistry.BoundKeys
            ?? OpRegistry.All
                .Select(op => op.Definition.Key)
                .OrderBy(key => key, StringComparer.Ordinal)
                .ToArray();
        return Task.FromResult(new HostOpsCatalogData(HostProtocol.ContractVersion, keys));
    }
}
