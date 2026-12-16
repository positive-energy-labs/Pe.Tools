using System.IO;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Space;

/// <summary>Result of checking primary-document SDK changes since the worker copy basis.</summary>
public sealed record PrimaryChangeIntervalCheck(
    bool Complete,
    bool IntersectingChange,
    DocumentBasisRef CopyBasis,
    DocumentBasisRef CurrentBasis,
    IReadOnlyList<long> IntersectingElementIds,
    string? Reason = null
);

/// <summary>
///     Captures a scoped VersionGuid fingerprint for a primary or auxiliary worker Revit opening, reusing
///     <see cref="SavedFileWorkerEligibility" /> and <see cref="WorkerCorrespondence" />.
/// </summary>
public static class AcquisitionFingerprint {
    public static SavedFileWorkerRefusal? CheckEligibility(Document document) =>
        SavedFileWorkerEligibility.Check(
            document.IsModified,
            document.IsModelInCloud,
            document.PathName,
            !string.IsNullOrEmpty(document.PathName) && File.Exists(document.PathName));

    /// <summary>
    ///     Captures the opening's own SDK basis, document VersionGuid, scoped element VersionGuid fingerprint,
    ///     and every <see cref="RevitLinkInstance" />'s loaded state, link document VersionGuid, transform, and worksets.
    /// </summary>
    public static AcquisitionFingerprintRecord Capture(
        Document host,
        IEnumerable<Element>? scopedHostElements = null,
        IReadOnlyDictionary<string, IEnumerable<Element>>? scopedLinkElements = null
    ) {
        var basis = PeDocumentIdentity.Observe(host).ToWire();
        var refusal = CheckEligibility(host);
        var hostWorksets = SessionAcquisition.OpenWorksets(host);
        var hostVersion = ReadDocumentVersionGuid(host);

        var stamped = new List<ScopedElementVersion>();
        foreach (var element in scopedHostElements ?? CollectObstacleCandidates(host)) {
            if (element is null) continue;
            stamped.Add(new ScopedElementVersion(null, element.UniqueId, FormatVersionGuid(element.VersionGuid)));
        }

        var links = new List<LinkInstanceFingerprint>();
        var linkInstances = new FilteredElementCollector(host)
            .OfClass(typeof(RevitLinkInstance))
            .Cast<RevitLinkInstance>()
            .OrderBy(link => link.UniqueId, StringComparer.Ordinal)
            .ToList();

        foreach (var link in linkInstances) {
            var linked = link.GetLinkDocument();
            var toHost = Matrix(link.GetTotalTransform());
            if (linked is null) {
                var type = host.GetElement(link.GetTypeId()) as RevitLinkType;
                var state = type?.GetLinkedFileStatus() is LinkedFileStatus.Unloaded or LinkedFileStatus.LocallyUnloaded
                    or LinkedFileStatus.InClosedWorkset
                    ? SceneSourceState.Unloaded
                    : SceneSourceState.Unavailable;
                links.Add(new LinkInstanceFingerprint(link.UniqueId, state, null, toHost, ""));
                continue;
            }

            var linkVersion = ReadDocumentVersionGuid(linked);
            var linkWorksets = SessionAcquisition.OpenWorksets(linked);
            var linkElements = scopedLinkElements is not null && scopedLinkElements.TryGetValue(link.UniqueId, out var explicitSet)
                ? explicitSet
                : CollectObstacleCandidates(linked);
            var linkStamps = new List<ScopedElementVersion>();
            foreach (var element in linkElements) {
                if (element is null) continue;
                var stamp = new ScopedElementVersion(link.UniqueId, element.UniqueId, FormatVersionGuid(element.VersionGuid));
                linkStamps.Add(stamp);
                stamped.Add(stamp);
            }
            var linkHash = WorkerCorrespondence.ComputeElementsFingerprint(linkStamps);
            links.Add(new LinkInstanceFingerprint(link.UniqueId, SceneSourceState.Loaded, linkVersion, toHost, linkWorksets, linkHash));
        }

        var overallHash = WorkerCorrespondence.ComputeElementsFingerprint(stamped);
        return new AcquisitionFingerprintRecord(
            basis,
            hostVersion,
            overallHash,
            stamped.Count,
            links,
            hostWorksets,
            refusal is null ? host.PathName : null,
            refusal);
    }

    /// <summary>
    ///     Queries SDK <c>PeDocumentIdentity.ChangesSince</c> on the primary document from <paramref name="copyBasis" />
    ///     and checks for opaque intervals or changes intersecting the acquired scope (or any element when scope is null).
    /// </summary>
    public static PrimaryChangeIntervalCheck CheckPrimaryChangesSince(
        Document primary,
        DocumentBasisRef copyBasis,
        IReadOnlySet<long>? scopedHostElementIds = null
    ) {
        var afterSdk = PeDocumentIdentity.Observe(primary);
        var afterWire = afterSdk.ToWire();
        if (afterWire == copyBasis) {
            return new PrimaryChangeIntervalCheck(true, false, copyBasis, afterWire, []);
        }

        var interval = PeDocumentIdentity.ChangesSince(primary, copyBasis.ToSdk());
        var opacity = DocumentIntervalPolicy.CheckInterval(interval, copyBasis.ToSdk(), afterSdk);
        if (opacity.IsOpaque) {
            return new PrimaryChangeIntervalCheck(false, true, copyBasis, afterWire, [],
                opacity.Reason ?? "Opaque SDK change interval on primary document.");
        }

        var touched = new HashSet<long>();
        foreach (var change in interval.Changes) {
            foreach (var id in change.Added) touched.Add(id);
            foreach (var id in change.Modified) touched.Add(id);
            foreach (var id in change.Deleted) touched.Add(id);
        }

        if (touched.Count == 0) {
            return new PrimaryChangeIntervalCheck(true, false, copyBasis, afterWire, []);
        }

        if (scopedHostElementIds is null) {
            var all = touched.OrderBy(id => id).ToArray();
            return new PrimaryChangeIntervalCheck(true, true, copyBasis, afterWire, all,
                $"Primary document recorded {all.Length} element change(s) since copy.");
        }

        var intersecting = new List<long>();
        foreach (var id in touched) {
            if (scopedHostElementIds.Contains(id)) {
                intersecting.Add(id);
                continue;
            }
            var element = primary.GetElement(id.ToElementId());
            if (element is RevitLinkInstance or RevitLinkType or Level or ElementType) {
                intersecting.Add(id);
            }
        }
        intersecting.Sort();
        if (intersecting.Count > 0) {
            return new PrimaryChangeIntervalCheck(true, true, copyBasis, afterWire, intersecting,
                $"Primary document changed {intersecting.Count} intersecting/dependency element(s) since copy.");
        }

        return new PrimaryChangeIntervalCheck(true, false, copyBasis, afterWire, []);
    }

    private static IEnumerable<Element> CollectObstacleCandidates(Document doc) =>
        new FilteredElementCollector(doc)
            .WhereElementIsNotElementType()
            .Where(Partition.IsObstacleCandidate);

    private static string? ReadDocumentVersionGuid(Document doc) {
        try {
            using var version = Document.GetDocumentVersion(doc);
            return version.VersionGUID == Guid.Empty ? null : version.VersionGUID.ToString("D");
        } catch {
            return null;
        }
    }

    private static string FormatVersionGuid(Guid guid) =>
        guid == Guid.Empty ? "" : guid.ToString("D");

    private static IReadOnlyList<double> Matrix(Transform t) => [
        t.BasisX.X, t.BasisX.Y, t.BasisX.Z, 0,
        t.BasisY.X, t.BasisY.Y, t.BasisY.Z, 0,
        t.BasisZ.X, t.BasisZ.Y, t.BasisZ.Z, 0,
        t.Origin.X, t.Origin.Y, t.Origin.Z, 1
    ];
}
