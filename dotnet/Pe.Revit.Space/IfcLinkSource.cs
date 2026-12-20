using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Pe.Shared.RevitData;
using Pe.Space.Ifc;

namespace Pe.Revit.Space;

/// <summary>
///     Per-link-open owner of IFC readers, background file open/index, and M1-e shared-frame checks.
///     Binds every pass to link instance (UniqueId + transform), link document opening/revision, and IFC file identity + timestamp.
/// </summary>
internal static class IfcLinkSource {
    private readonly record struct LinkOpenKey(string HostDocumentKey, string LinkUniqueId, string LinkDocumentKey, DocumentOpenFence LinkFence, long LinkRevision);
    private readonly record struct FileIdentity(string IfcPath, long Length, DateTime LastWriteUtc);
    private readonly record struct LinkProbe(LinkOpenKey Key, Frame3 Frame, string IfcPath, FileIdentity File, IfcFrameCheckResult? Freshness);
    private sealed record LinkCheckState(IfcFrameCheckResult Check, Frame3 CheckedTransform, FileIdentity File, IfcDocument? Document);
    private sealed record PendingOpen(string LinkDocumentKey, Task<IfcDocument> Task);

    private static readonly object Sync = new();
    private static readonly Dictionary<LinkOpenKey, LinkCheckState> Checks = [];
    private static readonly Dictionary<FileIdentity, PendingOpen> Prefetched = [];

    /// <summary>Starts opening and indexing the IFC file off Revit's API thread when the link is fresh and not yet checked.</summary>
    internal static void Prefetch(Partition partition) {
        try {
            if (!TryProbe(partition, out var probe) || probe.Freshness is not null) return;
            lock (Sync) {
                if (Checks.TryGetValue(probe.Key, out var existing) && (!SameFrame(existing.CheckedTransform, probe.Frame) || SameFile(existing.File, probe.File))) return;
                if (Prefetched.ContainsKey(probe.File)) return;
                if (Prefetched.Count >= 4) { var oldest = Prefetched.Keys.First(); DisposePending(Prefetched[oldest]); Prefetched.Remove(oldest); }
                var ifcPath = probe.IfcPath;
                Prefetched[probe.File] = new PendingOpen(partition.DocumentKey, Task.Run(() => IfcDocument.Open(ifcPath)));
            }
        } catch (Exception ex) { Serilog.Log.Debug(ex, "IFC prefetch skipped"); }
    }

    internal static (IfcDocument? Document, string? FallbackReason) Resolve(Partition partition, SceneBudget? budget = null, CancellationToken ct = default) {
        if (partition.Kind != SourceKind.IfcLink || partition.LinkInstanceUniqueId is not { Length: > 0 }) return (null, null);
        if (partition.Doc.IsModifiable) return (null, "link-modifiable");
        if (!TryProbe(partition, out var probe)) return (null, "ifc-path-unavailable");

        Task<IfcDocument>? pendingTask = null;
        lock (Sync) {
            if (Checks.TryGetValue(probe.Key, out var existing)) {
                if (!SameFrame(existing.CheckedTransform, probe.Frame)) return (null, "link-transform-changed");
                if (probe.Freshness is not null) { existing.Document?.Dispose(); Checks.Remove(probe.Key); return (null, probe.Freshness.FallbackReason); }
                if (SameFile(existing.File, probe.File)) return existing.Check.Passed ? (existing.Document, null) : (null, existing.Check.FallbackReason);
                existing.Document?.Dispose(); Checks.Remove(probe.Key);
            }
            if (probe.Freshness is null && Prefetched.TryGetValue(probe.File, out var pending)) pendingTask = pending.Task;
        }
        if (probe.Freshness is not null) return (null, probe.Freshness.FallbackReason);

        IfcDocument? opened = null;
        try {
            if (pendingTask is not null) {
                pendingTask.Wait(ct); // wait before claiming ownership so cancellation never leaks the handle
                var claimed = false;
                lock (Sync) { if (Prefetched.TryGetValue(probe.File, out var p) && ReferenceEquals(p.Task, pendingTask)) { Prefetched.Remove(probe.File); claimed = true; } }
                opened = claimed ? pendingTask.Result : IfcDocument.Open(probe.IfcPath);
            } else {
                ct.ThrowIfCancellationRequested();
                opened = IfcDocument.Open(probe.IfcPath);
            }
            var check = RunFrameCheck(partition, opened, budget);
            var state = new LinkCheckState(check, probe.Frame, probe.File, check.Passed ? opened : null);
            if (!check.Passed) { opened.Dispose(); opened = null; }
            lock (Sync) { if (Checks.TryGetValue(probe.Key, out var race)) race.Document?.Dispose(); Checks[probe.Key] = state; }
            return check.Passed ? (state.Document, null) : (null, check.FallbackReason);
        } catch (OperationCanceledException) { opened?.Dispose(); throw; }
        catch (Exception ex) {
            opened?.Dispose();
            if (pendingTask is not null) lock (Sync) { if (Prefetched.TryGetValue(probe.File, out var p) && ReferenceEquals(p.Task, pendingTask)) Prefetched.Remove(probe.File); }
            Serilog.Log.Warning(ex, "IFC direct reader fallback for {IfcPath}", probe.IfcPath);
            return (null, "ifc-open-failed");
        }
    }

    internal static void InvalidateDocument(string documentKey) {
        if (string.IsNullOrWhiteSpace(documentKey)) return;
        lock (Sync) {
            foreach (var k in Checks.Keys.Where(k => k.HostDocumentKey == documentKey || k.LinkDocumentKey == documentKey).ToList()) { Checks[k].Document?.Dispose(); Checks.Remove(k); }
            foreach (var f in Prefetched.Where(kv => kv.Value.LinkDocumentKey == documentKey).Select(kv => kv.Key).ToList()) { DisposePending(Prefetched[f]); Prefetched.Remove(f); }
        }
    }

    internal static bool TryGetProduct(IfcDocument doc, Element element, out IfcProductInfo product) {
        var guid = ReadIfcGuid(element);
        if (string.IsNullOrEmpty(guid)) { product = null!; return false; }
        return doc.TryGetProduct(guid!, out product);
    }

    private static bool TryProbe(Partition partition, out LinkProbe probe) {
        probe = default;
        if (partition.Kind != SourceKind.IfcLink || partition.LinkInstanceUniqueId is not { Length: > 0 } linkUid || partition.Doc.IsModifiable) return false;
        var linkPath = partition.Doc.PathName;
        if (string.IsNullOrWhiteSpace(linkPath) || !linkPath.EndsWith(".ifc.rvt", StringComparison.OrdinalIgnoreCase)) return false;
        var ifcPath = linkPath[..^4];
        var scope = partition.SessionScope;
        var key = new LinkOpenKey(partition.Placement.HostDocumentKey, linkUid, partition.DocumentKey, scope.Basis.Fence, scope.Basis.Revision);
        var ifcInfo = new FileInfo(ifcPath);
        DateTime? ifcMtime = ifcInfo.Exists ? ifcInfo.LastWriteTimeUtc : null;
        DateTime? linkMtime = File.Exists(linkPath) ? File.GetLastWriteTimeUtc(linkPath) : null;
        var freshness = IfcFrameCheck.CheckFreshness(ifcInfo.Exists, ifcMtime, linkMtime);
        var file = freshness is null ? new FileIdentity(ifcPath, ifcInfo.Length, ifcMtime!.Value) : default;
        probe = new LinkProbe(key, SpaceAcquisitionStore.FrameOf(partition.Transform), ifcPath, file, freshness);
        return true;
    }

    private static string? ReadIfcGuid(Element element) {
        static string? Str(Parameter? p) => p is { StorageType: StorageType.String } && p.AsString() is { } s && !string.IsNullOrWhiteSpace(s) ? s.Trim() : null;
        return Str(element.get_Parameter(BuiltInParameter.IFC_GUID)) ?? Str(element.LookupParameter("IfcGUID"));
    }

    private static IfcFrameCheckResult RunFrameCheck(Partition partition, IfcDocument ifcDoc, SceneBudget? budget) {
        var linkDoc = partition.Doc;
        IList<ElementId> allIds;
        using (var col = new FilteredElementCollector(linkDoc).WhereElementIsNotElementType())
            allIds = col.ToElementIds().OrderBy(id => id.Value()).ToList();
        if (allIds.Count == 0) return new(false, "too-few-matches", 0, 0);

        var candidates = new List<(Element Element, string GlobalId, IfcProductInfo Product, Aabb CoarseBox)>(128);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var targetBudget in new[] { 256, 1024, allIds.Count }) {
            var stride = Math.Max(1, allIds.Count / Math.Max(1, targetBudget));
            for (var i = 0; i < allIds.Count && candidates.Count < 128; i += stride) {
                var el = linkDoc.GetElement(allIds[i]);
                if (el is null || !Ingest.Allowed(el)) continue;
                var guid = ReadIfcGuid(el);
                if (string.IsNullOrEmpty(guid) || !seen.Add(guid!)) continue;
                if (!ifcDoc.TryGetProduct(guid!, out var prod) || prod.IsAssembly || !ifcDoc.IsExactlyFaceted(prod)) continue;
                if (el.ElementBounds(Transform.Identity) is { } coarseBox) candidates.Add((el, guid!, prod, coarseBox));
            }
            if (candidates.Count >= 32 || allIds.Count <= targetBudget) break;
        }
        var samples = new List<IfcFrameSample>(IfcFrameCheck.TargetSamples);
        var tris = new List<Tri>();
        var rows = new List<PrimRow>();
        foreach (var (el, guid, prod, _) in IfcFrameCheck.SelectCornerCandidates(candidates, static c => c.CoarseBox)) {
            var geom = ifcDoc.Tessellate(prod);
            if (geom.Omission != IfcOmissionReason.None || geom.Triangles.Length == 0) continue;
            tris.Clear(); rows.Clear();
            var read = new GeometryRead();
            // Exact native triangle-vertex box (not get_BoundingBox, which is loose on some faceted Revit elements); counts in the open source scope's calls and time.
            Ingest.Element(el, 0, 0, tris, Transform.Identity, rows, read, includeCurves: false, budget: budget, ledger: partition.Ledger);
            if (tris.Count == 0 || read.Failed) continue;
            var revitBox = Aabb.Empty;
            foreach (var t in tris) revitBox = revitBox.Include(t.A).Include(t.B).Include(t.C);
            samples.Add(new(guid, revitBox, geom.Bounds));
        }
        return IfcFrameCheck.Evaluate(samples);
    }

    private static void DisposePending(PendingOpen pending) =>
        _ = pending.Task.ContinueWith(static t => { if (t.Status == TaskStatus.RanToCompletion) t.Result.Dispose(); }, TaskScheduler.Default);

    private static bool SameFile(FileIdentity a, FileIdentity b) =>
        string.Equals(a.IfcPath, b.IfcPath, StringComparison.OrdinalIgnoreCase) && a.Length == b.Length && a.LastWriteUtc == b.LastWriteUtc;

    private static bool SameFrame(Frame3 a, Frame3 b) {
        static bool Eq(Vec3 u, Vec3 v) => Math.Abs(u.X - v.X) <= 1e-9 && Math.Abs(u.Y - v.Y) <= 1e-9 && Math.Abs(u.Z - v.Z) <= 1e-9;
        return Eq(a.Origin, b.Origin) && Eq(a.X, b.X) && Eq(a.Y, b.Y) && Eq(a.Z, b.Z);
    }
}
