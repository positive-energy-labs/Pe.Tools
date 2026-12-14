using System.Diagnostics;
using System.Globalization;
using System.Text;
using Pe.Revit;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Space;

/// <summary>Annotation datums are read by class, independently of model-category geometry and scene bounds.</summary>
public static class Levels {
    // Numerical only: Cleremont residuals <=3.3e-10 ft, nearest distinct pair 6.57e-4 ft; no architectural/visual grouping.
    private const double CoincidentFt = 1e-6;
    private sealed record Datum(long Id, string UniqueId, string Name, double ProjectElevationFt, bool BuildingStory,
        SceneLevelScope? Scope);

    private static readonly object CacheSync = new();
    private static readonly Dictionary<string, (long HostSeq, string LinkSignature, SceneLevels Levels)> Cache =
        new(StringComparer.OrdinalIgnoreCase);

    static Levels() {
        DocumentClock.DocumentClosed += key => { lock (CacheSync) Cache.Remove(key); };
        DocumentClock.DocumentRenamed += (oldKey, _) => { lock (CacheSync) Cache.Remove(oldKey); };
    }

    public static SceneLevels Read(Document host, System.Threading.CancellationToken cancellationToken = default) {
        var clock = Stopwatch.StartNew();
        var hostKey = PeDocumentIdentity.KeyOf(host).Value;
        var hostSeq = DocumentClock.Seq(hostKey);
        using var links = new FilteredElementCollector(host);
        var linkIds = links.OfClass(typeof(RevitLinkInstance)).ToElementIds().OrderBy(id => id.Value()).ToList();

        // Build a fast link signature (instance id, loaded open-id or unloaded status, placement matrix) so
        // warm reads skip re-iterating Level/ScopeBox parameters while any host edit or link reload invalidates.
        var sigBuilder = new StringBuilder(64 + (linkIds.Count * 48));
        var linkRows = new List<(long InstanceId, string Name, Document? Linked, Transform? Transform, string Status, string? Reason)>(linkIds.Count);
        try {
            foreach (var id in linkIds) {
                cancellationToken.ThrowIfCancellationRequested();
                if (host.GetElement(id) is not RevitLinkInstance instance) {
                    linkRows.Add((id.Value(), "Link instance", null, null, "unavailable", "Counted link instance could not be read."));
                    sigBuilder.Append(id.Value()).Append(":missing;");
                    continue;
                }
                var linked = instance.GetLinkDocument();
                var status = "loaded";
                string? reason = null;
                string stateToken;
                if (linked is null) {
                    status = "unavailable";
                    reason = "Link document is unavailable.";
                    if (host.GetElement(instance.GetTypeId()) is RevitLinkType type) {
                        var fileStatus = type.GetLinkedFileStatus();
                        status = fileStatus is LinkedFileStatus.Unloaded or LinkedFileStatus.LocallyUnloaded
                            or LinkedFileStatus.InClosedWorkset ? "unloaded" : "unavailable";
                        reason = $"Link document is {fileStatus}.";
                    }
                    stateToken = status + ":" + reason;
                } else {
                    var openId = PeDocumentIdentity.TryGetOpenId(linked, out var oid) ? oid : PeDocumentIdentity.KeyOf(linked).Value;
                    stateToken = "loaded:" + openId + ":" + DocumentClock.Seq(linked);
                }
                var xf = instance.GetTotalTransform();
                linkRows.Add((instance.Id.Value(), instance.Name, linked, xf, status, reason));
                sigBuilder.Append(instance.Id.Value()).Append('|').Append(stateToken).Append('|')
                    .Append(xf.Origin.X.ToString("R", CultureInfo.InvariantCulture)).Append(',')
                    .Append(xf.Origin.Y.ToString("R", CultureInfo.InvariantCulture)).Append(',')
                    .Append(xf.Origin.Z.ToString("R", CultureInfo.InvariantCulture)).Append(',')
                    .Append(xf.BasisZ.X.ToString("R", CultureInfo.InvariantCulture)).Append(',')
                    .Append(xf.BasisZ.Y.ToString("R", CultureInfo.InvariantCulture)).Append(',')
                    .Append(xf.BasisZ.Z.ToString("R", CultureInfo.InvariantCulture)).Append(';');
            }
            var linkSig = sigBuilder.ToString();
            // Only serve from cache when host is unmodified OR DocumentClock has actively tracked its sequence.
            var canCache = !host.IsModifiable && (!host.IsModified || hostSeq > 0);
            if (canCache) {
                lock (CacheSync) {
                    if (Cache.TryGetValue(hostKey, out var cached)
                        && cached.HostSeq == hostSeq
                        && string.Equals(cached.LinkSignature, linkSig, StringComparison.Ordinal)) {
                        clock.Stop();
                        return cached.Levels with {
                            Work = new SceneLevelWork(clock.Elapsed.TotalMilliseconds, cached.Levels.Work.StartPrivateBytes, cached.Levels.Work.EndPrivateBytes)
                        };
                    }
                }
            }

            var startBytes = SceneBudget.SamplePrivateBytes();
            var sources = new List<SceneLevelSource>();
            var planes = new List<(XYZ Point, XYZ Normal, List<SceneLevelMember> Members)>();
            var documents = new Dictionary<Document, (int Count, List<Datum> Levels, List<long> Missing)>();

            void ReadDoc(Document? document, long? instanceId, string name, Transform transform, string status, string? reason) {
                cancellationToken.ThrowIfCancellationRequested();
                var source = sources.Count;
                if (document is null) {
                    sources.Add(new SceneLevelSource(source, null, instanceId, name, status, null, [], reason));
                    return;
                }
                if (!documents.TryGetValue(document, out var data)) {
                    using var collector = new FilteredElementCollector(document);
                    var ids = collector.OfClass(typeof(Level)).ToElementIds();
                    data = (ids.Count, [], []);
                    foreach (var id in ids) {
                        cancellationToken.ThrowIfCancellationRequested();
                        if (document.GetElement(id) is not Level level) { data.Missing.Add(id.Value()); continue; }
                        // FOOTGUN: Level.Elevation uses the selected base point. Cleremont differs by 737 ft;
                        // one linked file even mixes bases. ProjectElevation alone shares the geometry frame.
                        using var scopeParam = level.get_Parameter(BuiltInParameter.DATUM_VOLUME_OF_INTEREST);
                        var scopeId = scopeParam?.AsElementId();
                        var scope = scopeId is not null && document.GetElement(scopeId) is { } box
                            ? new SceneLevelScope(box.Id.Value(), box.Name) : null;
                        using var storyParam = level.get_Parameter(BuiltInParameter.LEVEL_IS_BUILDING_STORY);
                        data.Levels.Add(new Datum(level.Id.Value(), level.UniqueId, level.Name, level.ProjectElevation,
                            storyParam?.AsInteger() == 1, scope));
                    }
                    documents.Add(document, data);
                }
                sources.Add(new SceneLevelSource(source, PeDocumentIdentity.KeyOf(document).Value, instanceId, name, "loaded",
                    data.Count, data.Missing, data.Missing.Count == 0 ? null : "Counted level ids could not be read."));
                var normal = transform.OfVector(XYZ.BasisZ).Normalize();
                foreach (var level in data.Levels) {
                    var point = transform.OfPoint(new XYZ(0, 0, level.ProjectElevationFt));
                    var member = new SceneLevelMember(source, level.Id, level.UniqueId, level.Name,
                        level.ProjectElevationFt, level.BuildingStory, level.Scope);
                    var coincident = planes.FindIndex(p => Math.Abs(Math.Abs(p.Normal.DotProduct(normal)) - 1) < 1e-10
                        && Math.Abs(p.Normal.DotProduct(point - p.Point)) <= CoincidentFt);
                    if (coincident >= 0) planes[coincident].Members.Add(member);
                    else planes.Add((point, normal, [member]));
                }
            }

            using (var identity = Transform.Identity)
                ReadDoc(host, null, host.Title, identity, "loaded", null);
            foreach (var row in linkRows) {
                if (row.Transform is null) {
                    sources.Add(new SceneLevelSource(sources.Count, null, row.InstanceId, row.Name, row.Status, null, [], row.Reason));
                    continue;
                }
                ReadDoc(row.Linked, row.InstanceId, row.Name, row.Transform, row.Status, row.Reason);
            }
            clock.Stop();
            var endBytes = SceneBudget.SamplePrivateBytes();
            var result = new SceneLevels(sources, planes.OrderBy(p => p.Point.Z).Select(p => new SceneLevelPlane(
                new[] { p.Point.X, p.Point.Y, p.Point.Z }, new[] { p.Normal.X, p.Normal.Y, p.Normal.Z }, p.Members)).ToList(),
                new SceneLevelWork(clock.Elapsed.TotalMilliseconds, startBytes, endBytes));
            if (canCache) {
                lock (CacheSync) Cache[hostKey] = (hostSeq, linkSig, result);
            }
            return result;
        } finally {
            foreach (var row in linkRows) row.Transform?.Dispose();
        }
    }
}
