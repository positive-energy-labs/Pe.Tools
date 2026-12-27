using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Ui;
using Pe.Shared.RevitData;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Extensions.ProjDocument;

public static class DocumentTrackerHost {
    public static IUiDocumentTracker? Current { get; set; }
}

public sealed record QueuedDocumentAct(DocumentKey Key, OpenFence Fence);

public static class DocumentIdentityExtensions {
    public static DocumentKey GetDocumentKey(this Document doc) {
        if (doc == null) throw new ArgumentNullException(nameof(doc));
        return DocumentTracker.GetOrBuildDocumentKey(DocumentTrackerHost.Current, doc);
    }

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

    public static string SourceKeyOf(DocumentKey key) {
        if (!string.IsNullOrWhiteSpace(key.CloudProjectGuid) && !string.IsNullOrWhiteSpace(key.CloudModelGuid))
            return $"cloud:{key.CloudProjectGuid}:{key.CloudModelGuid}";
        if (!string.IsNullOrWhiteSpace(key.CentralPath))
            return $"file:{HashPath(key.CentralPath!)}";
        if (!string.IsNullOrWhiteSpace(key.ModelPath))
            return $"file:{HashPath(key.ModelPath!)}";
        return key.Id;
    }

    public static string SourceKeyOf(DocumentBasis basis) {
        if (basis.DocumentKeyId.StartsWith("cloud:", StringComparison.Ordinal))
            return basis.DocumentKeyId;
        if (!string.IsNullOrWhiteSpace(basis.Opening.CentralModelPath))
            return $"file:{HashPath(basis.Opening.CentralModelPath!)}";
        if (!string.IsNullOrWhiteSpace(basis.Opening.PathName))
            return $"file:{HashPath(basis.Opening.PathName!)}";
        return basis.DocumentKeyId;
    }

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

    public static DocumentOpenFence ToWireFence(this OpenFence fence) =>
        new(fence.OpenIncarnationId, fence.OpenSequence.ToString(CultureInfo.InvariantCulture), 0);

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

    public static QueuedDocumentAct CaptureQueuedAct(this Document doc, Func<string, Exception> refuse) =>
        doc.TryGetOpenLifetime(out var key, out var fence)
            ? new QueuedDocumentAct(key, fence)
            : throw refuse("stale-fence");

    public static Document ResolveQueuedAct(
        this QueuedDocumentAct act,
        UIApplication ui,
        CancellationToken cancellationToken,
        Func<string, Exception> refuse) {
        cancellationToken.ThrowIfCancellationRequested();
        var tracker = DocumentTrackerHost.Current;
        if (tracker is not null) {
            var resolution = tracker.ResolveActTarget(ui, act.Key.Id, act.Fence);
            if (resolution.Resolved && resolution.Document is not null)
                return resolution.Document;
            var code = resolution.RefusalReason switch {
                ActTargetRefusalReason.Ambiguous => "ambiguous",
                ActTargetRefusalReason.LinkedReadOnly => "linked-read-only",
                _ => "stale-fence"
            };
            throw refuse(code);
        }
        var active = ui.ActiveUIDocument?.Document;
        if (active is { IsValidObject: true } && active.DocumentKeyId() == act.Key.Id)
            return active;
        throw refuse("stale-fence");
    }

    public static IEnumerable<(Definition definition, ElementBinding binding)> GetProjectParameterBindings(
        this Document doc
    ) {
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));
        if (doc.IsFamilyDocument)
            yield break;

        var iterator = doc.ParameterBindings.ForwardIterator();
        while (iterator.MoveNext()) {
            if (iterator is { Key: { } definition, Current: ElementBinding binding })
                yield return (definition, binding);
        }
    }

    public static ModelPath? GetDocumentModelPath(this Document doc) {
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));

        try {
            if (doc.IsWorkshared)
                return doc.GetWorksharingCentralModelPath();
        } catch {
        }

        return doc switch {
            { IsModelInCloud: true } => doc.GetCloudModelPath(),
            { PathName.Length: > 0 } => new FilePath(doc.PathName),
            _ => null
        };
    }

    public static string? GetDocumentPath(this Document doc) {
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));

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
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));

        try {
            if (!doc.IsModelInCloud)
                return null;

            return doc.GetDocumentModelPath()?.GetProjectGUID().ToString("D");
        } catch {
            return null;
        }
    }

    public static string? GetCloudModelGuid(this Document doc) {
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));

        try {
            if (!doc.IsModelInCloud)
                return null;

            return doc.GetDocumentModelPath()?.GetModelGUID().ToString("D");
        } catch {
            return null;
        }
    }

    public static string? GetCloudModelUrn(this Document doc) {
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));

        try {
            if (!doc.IsModelInCloud)
                return null;

            var urn = doc.GetCloudModelUrn();
            return string.IsNullOrWhiteSpace(urn) ? null : urn;
        } catch {
            return null;
        }
    }

    public static string? TryGetCloudModelUrn(this Document doc) {
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));

        try {
            if (!doc.IsModelInCloud)
                return null;

            var urn = doc.GetCloudModelUrn();
            return string.IsNullOrWhiteSpace(urn) ? null : urn;
        } catch {
            return null;
        }
    }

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
