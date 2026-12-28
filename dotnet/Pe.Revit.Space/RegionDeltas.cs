using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Public.Db;
using Pe.Shared.RevitData;

namespace Pe.Revit.Space;

internal static class RegionDeltas {
    internal static SourceChangeDelta[] Collect(World world, SearchedRegion region) {
        var partitionsByPlacement = world.Partitions.ToDictionary(p => p.Placement);
        var currentByPlacement = world.Observations.ToDictionary(s => s.Placement);
        var deltas = new List<SourceChangeDelta>(region.Sources.Count);

        foreach (var prior in region.Sources) {
            if (prior.Availability != SceneSourceState.Loaded) continue;
            if (!partitionsByPlacement.TryGetValue(prior.Placement, out var partition)
                || !currentByPlacement.TryGetValue(prior.Placement, out var current)
                || prior.Revision.Basis is not { } priorBasis
                || current.Revision.Basis is not { } currentBasis) {
                deltas.Add(new SourceChangeDelta(prior.Placement, null, Complete: false, [], [], [],
                    "Missing loaded source document or SDK basis."));
                continue;
            }

            if (priorBasis == currentBasis) {
                deltas.Add(new SourceChangeDelta(prior.Placement, new DocumentChangeSpan(priorBasis, currentBasis),
                    Complete: true, [], [], []));
                continue;
            }

            var interval = partition.Doc.ChangesSince(priorBasis.ToSdk());
            var afterSdk = partition.Doc.CaptureBasis();
            var span = new DocumentChangeSpan(priorBasis, afterSdk.ToWire());
            var opacity = DocumentIntervalPolicy.CheckInterval(interval, priorBasis.ToSdk(), afterSdk);
            if (opacity.IsOpaque) {
                deltas.Add(new SourceChangeDelta(prior.Placement, span, Complete: false, [], [], [], opacity.Reason));
                continue;
            }

            var addedIds = new HashSet<long>(interval.AddedElementIds);
            var modifiedIds = new HashSet<long>(interval.ModifiedElementIds);
            var deletedIds = new HashSet<long>(interval.DeletedElementIds);

            var added = ReadChangedBoxes(partition, addedIds, deletedIds);
            var modified = ReadChangedBoxes(partition, modifiedIds, deletedIds);
            deltas.Add(new SourceChangeDelta(prior.Placement, span, Complete: true, added, modified, deletedIds.ToArray()));
        }

        return deltas.ToArray();
    }

    private static ChangedElementBox[] ReadChangedBoxes(Partition partition, HashSet<long> ids, HashSet<long> deletedIds) {
        if (ids.Count == 0) return [];
        var result = new List<ChangedElementBox>(ids.Count);
        foreach (var id in ids) {
            var element = partition.Doc.GetElement(id.ToElementId());
            if (element is null) {
                if (deletedIds.Contains(id)) continue;
                result.Add(new ChangedElementBox(id, null, null, null, Readable: false));
                continue;
            }
            var subject = element switch {
                Level => ChangeSubject.Level,
                ElementType => ChangeSubject.ElementType,
                ImportInstance => ChangeSubject.Import,
                _ => ChangeSubject.Obstacle
            };
            if (subject is ChangeSubject.Level or ChangeSubject.ElementType) {
                result.Add(new ChangedElementBox(id, element.UniqueId, null, null, true, subject));
                continue;
            }
            if (!Partition.IsObstacleCandidate(element)) continue;
            result.Add(new ChangedElementBox(id, element.UniqueId, element.Category?.Name,
                partition.SceneBounds(element), true, subject));
        }
        return result.ToArray();
    }
}
