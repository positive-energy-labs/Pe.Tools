using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Extensions.ProjDocument;

public static class DocumentIdentityExtensions {
    public static bool TryGetOpenLifetime(this Document doc, out DocumentKey key, out OpenFence fence) {
        try {
            var basis = PeDocumentIdentity.Observe(doc);
            (key, fence) = (basis.Key, basis.Fence);
            return true;
        } catch (InvalidOperationException) {
            key = default;
            fence = null!;
            return false;
        }
    }

    public static DocumentActTarget CaptureQueuedAct(this Document doc, Func<string, Exception> refuse) =>
        doc.TryGetOpenLifetime(out var key, out var fence)
            ? new DocumentActTarget(key, fence)
            : throw refuse("stale-fence");

    public static Document ResolveQueuedAct(this DocumentActTarget act, Autodesk.Revit.UI.UIApplication ui,
        CancellationToken cancellationToken, Func<string, Exception> refuse) {
        cancellationToken.ThrowIfCancellationRequested();
        var (document, refusal) = PeDocumentIdentity.ResolveActTarget(ui, act);
        return document ?? throw refuse(refusal is null or "not-found" or "document-closed" ? "stale-fence" : refusal);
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


}
