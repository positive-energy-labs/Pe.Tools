using Autodesk.Revit.DB;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Ui;
using Pe.Shared.RevitData;
using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Extensions.ProjDocument;

public static class DocumentTrackerHost {
    private static readonly ConcurrentDictionary<(string IncarnationId, long OpenSequence), (string Key, int Epoch)> FallbackKeyEpochs = new();

    public static IUiDocumentTracker? Current { get; set; }
    public static Func<string, long, string, int>? KeyEpochResolver { get; set; }

    public static int ResolveKeyEpoch(OpenFence fence) {
        if (KeyEpochResolver is { } resolver)
            return resolver(fence.OpenIncarnationId, fence.OpenSequence, fence.DocumentKeyId);
        if (string.IsNullOrWhiteSpace(fence.OpenIncarnationId) || string.IsNullOrWhiteSpace(fence.DocumentKeyId))
            return 0;
        var slot = (fence.OpenIncarnationId, fence.OpenSequence);
        var updated = FallbackKeyEpochs.AddOrUpdate(
            slot,
            static (_, key) => (key, 0),
            static (_, prev, key) => string.Equals(prev.Key, key, StringComparison.Ordinal)
                ? prev
                : (key, prev.Epoch + 1),
            fence.DocumentKeyId);
        return updated.Epoch;
    }

    public static void ResetFallbackKeyEpochs() => FallbackKeyEpochs.Clear();
}

public static class DocumentIdentityExtensions {
    public static DocumentKey GetDocumentKey(this Document doc) =>
        DocumentTracker.GetOrBuildDocumentKey(DocumentTrackerHost.Current, doc ?? throw new ArgumentNullException(nameof(doc)));

    public static string DocumentKeyId(this Document doc) => doc.GetDocumentKey().Id;

    public static bool TryGetDocumentKey(this Document doc, out DocumentKey key) {
        try {
            if (doc is { IsValidObject: true }) {
                key = doc.GetDocumentKey();
                return !string.IsNullOrWhiteSpace(key.Id);
            }
        } catch {
        }
        key = null!;
        return false;
    }

    public static bool TryGetDocumentKeyByIdentifier(string? identifier, out string keyId) {
        if (!string.IsNullOrWhiteSpace(identifier)
            && DocumentTrackerHost.Current?.TryFindByIdentifier(identifier) is { } tracked) {
            keyId = tracked.Key.Id;
            return true;
        }
        keyId = string.Empty;
        return false;
    }

    public static string DocumentSourceKey(this Document doc) => SourceKeyOf(doc.GetDocumentKey());

    public static string SourceKeyOf(DocumentKey key) =>
        !string.IsNullOrWhiteSpace(key.CloudProjectGuid) && !string.IsNullOrWhiteSpace(key.CloudModelGuid)
            ? $"cloud:{key.CloudProjectGuid}:{key.CloudModelGuid}"
            : SourceKeyFromPaths(key.Id, key.CentralPath, key.ModelPath);

    public static string SourceKeyOf(DocumentBasis basis) =>
        basis.DocumentKeyId.StartsWith("cloud:", StringComparison.Ordinal)
            ? basis.DocumentKeyId
            : SourceKeyFromPaths(basis.DocumentKeyId, basis.Opening.CentralModelPath, basis.Opening.PathName);

    public static DocumentBasis CaptureBasis(this Document doc) =>
        DocumentTracker.CaptureBasisOrUntracked(DocumentTrackerHost.Current, doc);

    public static DocumentChangeInterval ChangesSince(this Document doc, DocumentBasis beforeBasis) =>
        DocumentTracker.ChangesSinceOrUntracked(DocumentTrackerHost.Current, doc, beforeBasis);

    public static bool TryGetOpenId(this Document doc, out string openId) {
        if (doc is { IsValidObject: true } && DocumentTrackerHost.Current?.TryGet(doc) is { } tracked) {
            openId = tracked.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
            return true;
        }
        openId = string.Empty;
        return false;
    }

    public static DocumentOpenFence ToWireFence(this OpenFence fence, int? keyEpoch = null) =>
        new(
            fence.OpenIncarnationId,
            fence.OpenSequence.ToString(CultureInfo.InvariantCulture),
            keyEpoch ?? DocumentTrackerHost.ResolveKeyEpoch(fence));

    public static bool TryGetOpenLifetime(this Document doc, out DocumentKey key, out OpenFence fence) {
        try {
            if (doc is { IsValidObject: true }) {
                if (DocumentTrackerHost.Current?.TryGet(doc) is { } tracked) {
                    key = tracked.Key;
                    fence = tracked.Fence;
                    return true;
                }
                var basis = doc.CaptureBasis();
                key = doc.GetDocumentKey();
                fence = basis.Fence;
                return true;
            }
        } catch (InvalidOperationException) {
        }
        key = null!;
        fence = null!;
        return false;
    }

    public static IEnumerable<(Definition definition, ElementBinding binding)> GetProjectParameterBindings(this Document doc) {
        if (doc == null) throw new ArgumentNullException(nameof(doc));
        if (doc.IsFamilyDocument) yield break;

        var iterator = doc.ParameterBindings.ForwardIterator();
        while (iterator.MoveNext()) {
            if (iterator is { Key: { } definition, Current: ElementBinding binding })
                yield return (definition, binding);
        }
    }

    public static ModelPath? GetDocumentModelPath(this Document doc) {
        if (doc == null) throw new ArgumentNullException(nameof(doc));
        try {
            if (doc.IsWorkshared) return doc.GetWorksharingCentralModelPath();
        } catch {
        }
        return doc switch {
            { IsModelInCloud: true } => doc.GetCloudModelPath(),
            { PathName.Length: > 0 } => new FilePath(doc.PathName),
            _ => null
        };
    }

    public static string? GetDocumentPath(this Document doc) {
        if (doc == null) throw new ArgumentNullException(nameof(doc));
        try {
            using var modelPath = doc.GetDocumentModelPath();
            if (modelPath != null) {
                var userVisiblePath = ModelPathUtils.ConvertModelPathToUserVisiblePath(modelPath);
                if (!string.IsNullOrWhiteSpace(userVisiblePath)) return userVisiblePath;
            }
        } catch {
        }
        return string.IsNullOrWhiteSpace(doc.PathName) ? null : doc.PathName;
    }

    public static string? GetCloudProjectGuid(this Document doc) {
        if (doc == null) throw new ArgumentNullException(nameof(doc));
        try { return doc.IsModelInCloud ? doc.GetDocumentModelPath()?.GetProjectGUID().ToString("D") : null; } catch { return null; }
    }

    public static string? GetCloudModelGuid(this Document doc) {
        if (doc == null) throw new ArgumentNullException(nameof(doc));
        try { return doc.IsModelInCloud ? doc.GetDocumentModelPath()?.GetModelGUID().ToString("D") : null; } catch { return null; }
    }

    public static string? GetCloudModelUrn(this Document doc) {
        if (doc == null) throw new ArgumentNullException(nameof(doc));
        try {
            if (!doc.IsModelInCloud) return null;
            var urn = doc.GetCloudModelUrn();
            return string.IsNullOrWhiteSpace(urn) ? null : urn;
        } catch {
            return null;
        }
    }

    public static string? TryGetCloudModelUrn(this Document doc) => doc.GetCloudModelUrn();

    private static string SourceKeyFromPaths(string fallbackId, string? centralPath, string? pathName) =>
        !string.IsNullOrWhiteSpace(centralPath) ? $"file:{HashPath(centralPath!)}"
        : !string.IsNullOrWhiteSpace(pathName) ? $"file:{HashPath(pathName!)}"
        : fallbackId;

    private static string HashPath(string path) {
        string normalized;
        try { normalized = Path.GetFullPath(path); } catch { normalized = path; }
        normalized = normalized.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant();
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(normalized));
        var sb = new StringBuilder(24);
        for (var i = 0; i < 12; i++)
            _ = sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
        return sb.ToString();
    }
}
