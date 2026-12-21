using Autodesk.Revit.DB;
using Pe.Revit.Global.Services.Document;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using System.Security.Cryptography;

namespace Pe.Revit.Global.Services.Host;

internal static class CopyInspectionOp {
    [Op("instances.inspect-copy", OpSubject.None, OpTouches.Metadata, Internal = true, IsPublic = false,
        Title = "Inspect Disposable Copy", Does = "Read native worksharing metadata from the admitted copy before instances.open.",
        Thread = OpThread.Revit, Cost = OpCost.Bounded)]
    private static CopyInspection Inspect(CopyInspectionRequest request, CancellationToken cancellation) {
        if (HostRuntime.ConnectedSessionId is not { } session || request.Session != session
            || DocumentTrackerAccessor.Current?.Open.Any() != false)
            throw BridgeOperationExceptions.BadRequest("Copy inspection requires the exact new empty Revit process.");
        if (!Guid.TryParseExact(RevitReceiptTransport.CurrentRequestId, "D", out var slot))
            throw BridgeOperationExceptions.BadRequest("Missing copy inspection request ID.");

        var state = ProductRuntimeLayout.Current.State.RootPath;
        var home = Path.Combine(state, "pea-work");
        var directory = Path.Combine(home, $"pea-{slot:D}");
        var path = Path.Combine(directory, request.Family ? "model.rfa" : "model.rvt");
        foreach (var part in new[] { state, home, directory, path })
            if ((File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0)
                throw BridgeOperationExceptions.BadRequest("The copy path was redirected.");

        // Exclude writers and replacement throughout the digest check and native inspection.
        using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[128 * 1024];
        int read;
        while ((read = file.Read(buffer, 0, buffer.Length)) != 0) {
            cancellation.ThrowIfCancellationRequested();
            hash.AppendData(buffer, 0, read);
        }
        var digest = BitConverter.ToString(hash.GetHashAndReset()).Replace("-", "").ToLowerInvariant();
        if (file.Length == 0 || request.Sha256 != digest)
            throw BridgeOperationExceptions.BadRequest("The disposable bytes changed before copy inspection.");
        using var info = BasicFileInfo.Extract(path);
        return new CopyInspection(path, digest, info.IsWorkshared);
    }
}
