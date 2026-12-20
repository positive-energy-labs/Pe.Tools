using System.IO;
using Pe.Shared.RevitData;
using Pe.Space.Ifc;

namespace Pe.Revit.Space;

/// <summary>
///     Per-link-open owner of IFC readers and M1-e shared-frame checks. Binds every pass to link instance
///     (UniqueId + transform), link document opening/revision, and IFC file identity + timestamp.
/// </summary>
internal static class IfcLinkSource {
    private readonly record struct LinkOpenKey(string HostDocumentKey, string LinkUniqueId, string LinkDocumentKey, DocumentOpenFence LinkFence, long LinkRevision);
    private sealed record LinkCheckState(IfcFrameCheckResult Check, Frame3 CheckedTransform, string IfcPath, long IfcLength, DateTime IfcLastWriteUtc, IfcDocument? Document);

    private static readonly object Sync = new();
    private static readonly Dictionary<LinkOpenKey, LinkCheckState> Checks = [];

    internal static (IfcDocument? Document, string? FallbackReason) Resolve(Partition partition) {
        if (partition.Kind != SourceKind.IfcLink || partition.LinkInstanceUniqueId is not { Length: > 0 } linkUid) return (null, null);
        if (partition.Doc.IsModifiable) return (null, "link-modifiable");
        var linkPath = partition.Doc.PathName;
        if (string.IsNullOrWhiteSpace(linkPath) || !linkPath.EndsWith(".ifc.rvt", StringComparison.OrdinalIgnoreCase))
            return (null, "ifc-path-unavailable");
        var ifcPath = linkPath[..^4];

        var scope = partition.SessionScope;
        var key = new LinkOpenKey(partition.Placement.HostDocumentKey, linkUid, partition.DocumentKey, scope.Basis.Fence, scope.Basis.Revision);
        var currentFrame = SpaceAcquisitionStore.FrameOf(partition.Transform);
        var ifcExists = File.Exists(ifcPath);
        DateTime? ifcMtime = ifcExists ? File.GetLastWriteTimeUtc(ifcPath) : null;
        DateTime? linkMtime = File.Exists(linkPath) ? File.GetLastWriteTimeUtc(linkPath) : null;
        var ifcLen = ifcExists ? new FileInfo(ifcPath).Length : 0L;

        lock (Sync) {
            if (Checks.TryGetValue(key, out var existing)) {
                if (!SameFrame(existing.CheckedTransform, currentFrame)) return (null, "link-transform-changed");
                if (IfcFrameCheck.CheckFreshness(ifcExists, ifcMtime, linkMtime) is { } stale) {
                    existing.Document?.Dispose(); Checks.Remove(key); return (null, stale.FallbackReason);
                }
                if (string.Equals(existing.IfcPath, ifcPath, StringComparison.OrdinalIgnoreCase)
                    && existing.IfcLength == ifcLen && existing.IfcLastWriteUtc == ifcMtime!.Value)
                    return existing.Check.Passed ? (existing.Document, null) : (null, existing.Check.FallbackReason);
                existing.Document?.Dispose(); Checks.Remove(key);
            }
        }
        if (IfcFrameCheck.CheckFreshness(ifcExists, ifcMtime, linkMtime) is { } freshness) return (null, freshness.FallbackReason);

        IfcDocument? opened = null;
        try {
            opened = IfcDocument.Open(ifcPath);
            var check = RunFrameCheck(partition.Doc, opened);
            var state = new LinkCheckState(check, currentFrame, ifcPath, ifcLen, ifcMtime!.Value, check.Passed ? opened : null);
            if (!check.Passed) { opened.Dispose(); opened = null; }
            lock (Sync) {
                if (Checks.TryGetValue(key, out var race)) race.Document?.Dispose();
                Checks[key] = state;
            }
            return check.Passed ? (state.Document, null) : (null, check.FallbackReason);
        } catch (Exception ex) {
            opened?.Dispose();
            Serilog.Log.Warning(ex, "IFC direct reader fallback for {IfcPath}", ifcPath);
            return (null, "ifc-open-failed");
        }
    }

    internal static void InvalidateDocument(string documentKey) {
        if (string.IsNullOrWhiteSpace(documentKey)) return;
        lock (Sync) {
            foreach (var key in Checks.Keys.Where(k => k.HostDocumentKey == documentKey || k.LinkDocumentKey == documentKey).ToList()) {
                Checks[key].Document?.Dispose();
                Checks.Remove(key);
            }
        }
    }

    internal static bool TryGetProduct(IfcDocument doc, Element element, out IfcProductInfo product) {
        var guid = ReadIfcGuid(element);
        if (string.IsNullOrEmpty(guid)) { product = null!; return false; }
        return doc.TryGetProduct(guid!, out product);
    }

    private static string? ReadIfcGuid(Element element) {
        static string? Str(Parameter? p) => p is { StorageType: StorageType.String } && p.AsString() is { } s && !string.IsNullOrWhiteSpace(s) ? s.Trim() : null;
        return Str(element.get_Parameter(BuiltInParameter.IFC_GUID)) ?? Str(element.LookupParameter("IfcGUID"));
    }

    private static IfcFrameCheckResult RunFrameCheck(Document linkDoc, IfcDocument ifcDoc) {
        IList<ElementId> allIds;
        using (var col = new FilteredElementCollector(linkDoc).WhereElementIsNotElementType())
            allIds = col.ToElementIds().OrderBy(id => id.Value()).ToList();
        if (allIds.Count == 0) return new(false, "too-few-matches", 0, 0);

        var candidates = new List<(string GlobalId, IfcProductInfo Product, Aabb RevitBox)>(128);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var targetBudget in new[] { 256, 1024 }) {
            var stride = Math.Max(1, allIds.Count / targetBudget);
            for (var i = 0; i < allIds.Count && candidates.Count < 128; i += stride) {
                var el = linkDoc.GetElement(allIds[i]);
                if (el is null || !Ingest.Allowed(el)) continue;
                var guid = ReadIfcGuid(el);
                if (string.IsNullOrEmpty(guid) || !seen.Add(guid!)) continue;
                if (!ifcDoc.TryGetProduct(guid!, out var prod) || !ifcDoc.IsExactlyFaceted(prod)) continue;
                if (el.ElementBounds(Transform.Identity) is { } revitBox) candidates.Add((guid!, prod, revitBox));
            }
            if (candidates.Count >= 32 || allIds.Count <= targetBudget) break;
        }
        var samples = new List<IfcFrameSample>(IfcFrameCheck.TargetSamples);
        foreach (var (guid, prod, revitBox) in IfcFrameCheck.SelectCornerCandidates(candidates, static c => c.RevitBox)) {
            var geom = ifcDoc.Tessellate(prod);
            if (geom.Triangles.Length > 0) samples.Add(new(guid, revitBox, geom.Bounds));
        }
        return IfcFrameCheck.Evaluate(samples);
    }

    private static bool SameFrame(Frame3 a, Frame3 b) {
        static bool Eq(Vec3 u, Vec3 v) => Math.Abs(u.X - v.X) <= 1e-9 && Math.Abs(u.Y - v.Y) <= 1e-9 && Math.Abs(u.Z - v.Z) <= 1e-9;
        return Eq(a.Origin, b.Origin) && Eq(a.X, b.X) && Eq(a.Y, b.Y) && Eq(a.Z, b.Z);
    }
}