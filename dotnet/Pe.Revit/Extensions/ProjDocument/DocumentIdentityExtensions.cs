using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Extensions.ProjDocument;

public static class DocumentIdentityExtensions {
    /// <summary>
    ///     API thread only. The exact open lifetime of <paramref name="doc" /> (ADR 0060): its SDK key and full fence.
    ///     The SDK has no native-document-to-fence door, so the fence is read from this open's roster row; the open id
    ///     is used only to find that row. False when no SDK authority can name the document.
    /// </summary>
    public static bool TryGetOpenLifetime(this Document doc, out DocumentKey key, out OpenFence fence) {
        fence = null!;
        if (!PeDocumentIdentity.TryGetKey(doc, out key) || !PeDocumentIdentity.TryGetOpenId(doc, out var openId)) return false;
        try { fence = PeDocumentIdentity.ReadSnapshot().Documents.FirstOrDefault(row => row.Fence.OpenId == openId)?.Fence!; }
        catch (InvalidOperationException) { return false; }
        return fence is not null;
    }

    /// <summary>Capture the admitted opening before handing an effect off to another API turn.</summary>
    public static DocumentActTarget CaptureQueuedAct(this Document doc, Func<string, Exception> refuse) =>
        doc.TryGetOpenLifetime(out var key, out var fence)
            ? new DocumentActTarget(key, fence)
            : throw refuse("stale-fence");

    /// <summary>Resolve on the callback's API turn, immediately before running the effect.</summary>
    public static Document ResolveQueuedAct(this DocumentActTarget act, Autodesk.Revit.UI.UIApplication ui,
        CancellationToken cancellationToken, Func<string, Exception> refuse) {
        cancellationToken.ThrowIfCancellationRequested();
        var (document, refusal) = PeDocumentIdentity.ResolveActTarget(ui, act);
        return document ?? throw refuse(refusal is null or "not-found" or "document-closed" ? "stale-fence" : refusal);
    }

    /// <summary>
    ///     Returns <c>doc.ParameterBindings</c> as an IEnumerable of <c>(Definition, ElementBinding)</c>.
    ///     Revit exposes <c>DefinitionBindingMapIterator</c>, which is awkward for LINQ and composition.
    /// </summary>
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
            // Fall through to non-workshared path handling.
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
            // Fall through to the loaded file path when the model path is unavailable.
        }
        // Workshared links can expose an empty central path and a valid PathName (Cleremont, READING-REVIT U6).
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

    ////////////////////////////////////////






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
