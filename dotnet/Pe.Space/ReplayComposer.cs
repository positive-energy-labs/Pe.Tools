using System.Text;

namespace Pe.Space;

/// <summary>Outcome of composing multiple compatible <see cref="SpaceObservationSnapshot" />s into one snapshot.</summary>
public sealed record SpaceSnapshotComposeResult(SpaceObservationSnapshot? Snapshot, SpaceReplayGap? Gap);

public static partial class SpaceReplay {
    /// <summary>
    ///     Composes compatible <see cref="SpaceObservationSnapshot" />s taken at the exact same <see cref="EvidenceBasis" />
    ///     (host document, opening fence, revision, source set, placement transforms, open worksets) and rule version into
    ///     one snapshot carrying the exact list of constituent <see cref="SpaceSearch" />es — never fabricating a hull or
    ///     synthesizing summary rules. Refuses incompatible bases or conflicting chunk/element metadata.
    /// </summary>
    public static SpaceSnapshotComposeResult Compose(
        IReadOnlyList<SpaceObservationSnapshot> snapshots,
        string? composedObservationId = null
    ) {
        static SpaceSnapshotComposeResult Fail(
            SpaceReplayGapKind kind,
            string reason,
            RegionGap? regionGap = null,
            string? chunkSha = null,
            Placement? placement = null,
            string? subjectUniqueId = null
        ) => new(null, new SpaceReplayGap(kind, reason, regionGap, chunkSha, placement, subjectUniqueId));

        // A live read can repair the whole set once. Collect all digest conflicts while
        // validating, so a separate identity or metadata error still refuses repair.
        SpaceReplayGap? conflict = null;
        var conflictingDigests = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void Conflict(string reason, string sha, string previous, Placement? placement = null, string? uid = null) {
            conflict ??= new SpaceReplayGap(SpaceReplayGapKind.InvalidSnapshot, reason,
                ChunkSha256: sha, Placement: placement, SubjectUniqueId: uid);
            conflictingDigests.Add(sha);
            conflictingDigests.Add(previous);
        }

        // One structural check for every input, so a singleton returns only what replay and n-way composition accept.
        static string? Defect(SpaceObservationSnapshot? s, int index) =>
            s is not null && s.SchemaVersion != SpaceReplayProtocol.SchemaVersion
                ? $"Snapshot {index} has unsupported schema version {s.SchemaVersion}."
                : SnapshotDefect(s) is { } defect ? $"Snapshot {index}: {defect}" : null;

        if (snapshots is null || snapshots.Count == 0)
            return Fail(SpaceReplayGapKind.InvalidSnapshot, "At least one observation snapshot is required for composition.");

        for (var i = 0; i < snapshots.Count; i++)
            if (Defect(snapshots[i], i) is { } defect) return Fail(SpaceReplayGapKind.InvalidSnapshot, defect);

        var first = snapshots[0];
        if (snapshots.Count == 1) return new(first, null);

        var baseBasis = first.Basis;
        var baseRuleVersion = string.IsNullOrWhiteSpace(first.RuleVersion)
            ? SpaceReplayProtocol.DefaultRuleVersion
            : first.RuleVersion;

        // Each constituent search keeps its own omissions: one capture's omission never withholds another capture's box.
        var searches = new List<SpaceSearch>();
        var coverageGaps = new List<(CoverageGap Gap, int Snapshot)>();
        var observations = new HashSet<string>(StringComparer.Ordinal);
        var focusReadings = new Dictionary<(Placement Placement, string UniqueId), FocusReading>();
        var chunksBySha = new Dictionary<string, GeometryChunkRef>(StringComparer.OrdinalIgnoreCase);
        var shaByKey = new Dictionary<ObservationKey, string>();

        var placementOrder = baseBasis.Sources.Select(s => s.Placement).ToList();
        var mergedElementsByPlacement = placementOrder.ToDictionary(
            p => p,
            _ => new Dictionary<string, PlacedElementRef>(StringComparer.Ordinal));
        var kindByPlacement = new Dictionary<Placement, SourceKind>();
        var docKeyByPlacement = new Dictionary<Placement, string?>();
        var linkIdByPlacement = new Dictionary<Placement, long?>();
        var nameByPlacement = new Dictionary<Placement, string?>();
        var sdkSourceByPlacement = new Dictionary<Placement, string?>();
        var mergedLevels = first.Levels;
        var latestObservedAt = first.ObservedAt;

        for (var sIdx = 0; sIdx < snapshots.Count; sIdx++) {
            var snap = snapshots[sIdx];

            var b = snap.Basis;
            if (b.HostDocumentKey != baseBasis.HostDocumentKey)
                return Fail(SpaceReplayGapKind.OtherDocument,
                    $"Snapshot {sIdx} targets document '{b.HostDocumentKey}', expected '{baseBasis.HostDocumentKey}'.",
                    RegionGap.OtherDocument);
            if (b.Fence != baseBasis.Fence)
                return Fail(SpaceReplayGapKind.OtherOpening,
                    $"Snapshot {sIdx} targets a different opening fence than snapshot 0.",
                    RegionGap.OtherOpening);
            if (b.Revision != baseBasis.Revision)
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} revision {b.Revision} does not match snapshot 0 revision {baseBasis.Revision}.",
                    RegionGap.IncompleteInterval);
            var ruleVersion = string.IsNullOrWhiteSpace(snap.RuleVersion)
                ? SpaceReplayProtocol.DefaultRuleVersion
                : snap.RuleVersion;
            if (ruleVersion != baseRuleVersion)
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} rule version '{ruleVersion}' does not match '{baseRuleVersion}'.",
                    RegionGap.IncompleteInterval);
            if (!SourceObservations.SameSources(b.Sources, baseBasis.Sources))
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} sources, transforms, availability, worksets, or revisions do not match snapshot 0.",
                    RegionGap.IncompleteInterval);

            if (snap.ObservedAt > latestObservedAt) latestObservedAt = snap.ObservedAt;
            mergedLevels ??= snap.Levels;

            searches.AddRange(snap.Searches);
            // A repeated observation is one capture: its gaps count once. Distinct captures always count their own.
            if (string.IsNullOrEmpty(snap.ObservationId) || observations.Add(snap.ObservationId))
                coverageGaps.AddRange(snap.Coverage.Select(g => (g, sIdx)));

            foreach (var fr in snap.FocusReadings ?? []) {
                if (fr?.Subject is null || string.IsNullOrWhiteSpace(fr.Subject.SubjectUniqueId))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} contains an invalid focus reading.");
                var fk = (fr.Subject.Placement, fr.Subject.SubjectUniqueId);
                if (focusReadings.TryGetValue(fk, out var prevFr)) {
                    if (prevFr.Status != fr.Status || prevFr.Subject.DocumentKey != fr.Subject.DocumentKey)
                        return Fail(SpaceReplayGapKind.InvalidSnapshot,
                            $"Conflicting focus reading for '{fr.Subject.SubjectUniqueId}' on placement '{FormatPlacement(fr.Subject.Placement)}'.",
                            placement: fr.Subject.Placement, subjectUniqueId: fr.Subject.SubjectUniqueId);
                    var mergedBox = prevFr.Bounds is { } pb && fr.Bounds is { } rb ? pb.Union(rb) : prevFr.Bounds ?? fr.Bounds;
                    focusReadings[fk] = prevFr with { Bounds = mergedBox };
                } else {
                    focusReadings[fk] = fr;
                }
            }

            foreach (var chunk in snap.Chunks) {
                if (string.IsNullOrWhiteSpace(chunk.Sha256))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} contains a chunk with empty SHA-256.");
                var sha = chunk.Sha256.ToLowerInvariant();
                if (chunksBySha.TryGetValue(sha, out var existingChunk)) {
                    var ifcNativePair = existingChunk.Key with { Representation = chunk.Key.Representation } == chunk.Key
                        && existingChunk.Key.Representation is RepresentationKind.IfcMesh or RepresentationKind.NativeMesh
                        && chunk.Key.Representation is RepresentationKind.IfcMesh or RepresentationKind.NativeMesh;
                    if (existingChunk.ByteLength != chunk.ByteLength
                        || (!ifcNativePair && existingChunk.Key != chunk.Key)
                        || existingChunk.Precision != chunk.Precision
                        || existingChunk.RowCount != chunk.RowCount
                        || existingChunk.TriangleCount != chunk.TriangleCount
                        || existingChunk.HasCurves != chunk.HasCurves
                        || existingChunk.FormatVersion != chunk.FormatVersion)
                        return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Conflicting chunk metadata for digest '{sha}'.", chunkSha: sha);
                    if (ifcNativePair && chunk.Key.Representation == RepresentationKind.NativeMesh) chunksBySha[sha] = chunk;
                    if (shaByKey.TryGetValue(chunk.Key, out var other) && !string.Equals(other, sha, StringComparison.OrdinalIgnoreCase))
                        Conflict($"ObservationKey '{chunk.Key.SourceDocumentKey}/{chunk.Key.UniqueId}' maps to conflicting chunk digests '{other}' and '{sha}'.", sha, other);
                    shaByKey[chunk.Key] = sha;
                } else {
                    if (shaByKey.TryGetValue(chunk.Key, out var otherSha) && !string.Equals(otherSha, sha, StringComparison.OrdinalIgnoreCase))
                        Conflict(
                            $"ObservationKey '{chunk.Key.SourceDocumentKey}/{chunk.Key.UniqueId}' maps to conflicting chunk digests '{otherSha}' and '{sha}'.",
                            sha, otherSha);
                    chunksBySha[sha] = chunk;
                    shaByKey[chunk.Key] = sha;
                }
            }

            var snapSources = snap.Sources;
            if (snapSources.Count != baseBasis.Sources.Count)
                return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} source count ({snapSources.Count}) does not match basis source count ({baseBasis.Sources.Count}).");

            var seenPlacements = new HashSet<Placement>();
            foreach (var src in snapSources) {
                if (!seenPlacements.Add(src.Placement))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} contains duplicate placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                if (!mergedElementsByPlacement.TryGetValue(src.Placement, out var bySubject))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} references unknown placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                if (kindByPlacement.TryGetValue(src.Placement, out var existingKind) && existingKind != src.Kind)
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} source kind mismatch on placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                if (docKeyByPlacement.TryGetValue(src.Placement, out var existingDoc) && existingDoc != src.DocumentKey)
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} document key mismatch on placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                kindByPlacement[src.Placement] = src.Kind;
                docKeyByPlacement[src.Placement] = src.DocumentKey;
                if (src.LinkInstanceId is not null) linkIdByPlacement[src.Placement] = src.LinkInstanceId;
                if (!string.IsNullOrEmpty(src.Name)) nameByPlacement[src.Placement] = src.Name;
                if (!string.IsNullOrEmpty(src.SdkSource)) sdkSourceByPlacement[src.Placement] = src.SdkSource;

                foreach (var el in src.Elements) {
                    if (string.IsNullOrWhiteSpace(el.SubjectUniqueId))
                        return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} has empty SubjectUniqueId.", placement: src.Placement);
                    if (bySubject.TryGetValue(el.SubjectUniqueId, out var prev)) {
                        if (prev.ElementId != el.ElementId)
                            return Fail(SpaceReplayGapKind.InvalidSnapshot,
                                $"Conflicting ElementId for '{el.SubjectUniqueId}' on placement '{FormatPlacement(src.Placement)}'.",
                                placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);
                        if (prev.Outcome == AcquisitionOutcome.Acquired && el.Outcome == AcquisitionOutcome.Acquired
                            && !string.Equals(prev.ChunkSha256, el.ChunkSha256, StringComparison.OrdinalIgnoreCase)) {
                            var reason = $"Conflicting chunk digest for '{el.SubjectUniqueId}' on placement '{FormatPlacement(src.Placement)}'.";
                            if (prev.ChunkSha256 is not { Length: > 0 } previous || el.ChunkSha256 is not { Length: > 0 } current)
                                return Fail(SpaceReplayGapKind.InvalidSnapshot, reason, placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);
                            Conflict(reason, current, previous, src.Placement, el.SubjectUniqueId);
                        }

                        // At the same attested EvidenceBasis, Failed/Partial still fail closed, while a verified
                        // Acquired chunk dominates an earlier Approximate/Deferred reading of the same element.
                        var chosen = MergeElementOutcome(prev, el);
                        var box = prev.HostBox is { } pb && el.HostBox is { } eb ? pb.Union(eb) : prev.HostBox ?? el.HostBox;
                        bySubject[el.SubjectUniqueId] = chosen with {
                            HostBox = box,
                            Category = chosen.Category ?? prev.Category ?? el.Category,
                            CategoryId = chosen.CategoryId ?? prev.CategoryId ?? el.CategoryId,
                            HeightRole = chosen.HeightRole ?? prev.HeightRole ?? el.HeightRole,
                            Run = chosen.Run ?? prev.Run ?? el.Run,
                            OrientedBox = chosen.OrientedBox ?? prev.OrientedBox ?? el.OrientedBox
                        };
                    } else {
                        bySubject[el.SubjectUniqueId] = el;
                    }
                }
            }
        }

        if (conflict is not null) {
            if (!conflictingDigests.All(chunksBySha.ContainsKey)) return new(null, conflict);
            var involved = snapshots.Where(s => s.Chunks?.Any(c => conflictingDigests.Contains(c.Sha256)) == true);
            return new(null, conflict with {
                ConflictingChunkKeys = conflictingDigests.Select(sha => chunksBySha[sha].Key).Distinct().ToArray(),
                ConflictingObservationIds = involved.Select(s => s.ObservationId).ToArray()
            });
        }

        var mergedSources = new List<PlacedSourceSnapshot>(placementOrder.Count);
        var acquiredSubjects = new HashSet<(Placement Placement, string SubjectUniqueId)>();
        var resolvedDeferredSubjects = new HashSet<(Placement Placement, string SubjectUniqueId)>();
        var hasRemainingDeferred = false;
        for (var i = 0; i < placementOrder.Count; i++) {
            var placement = placementOrder[i];
            var elements = mergedElementsByPlacement[placement].Values
                .OrderBy(e => e.SubjectUniqueId, StringComparer.Ordinal)
                .ToArray();
            foreach (var el in elements) {
                if (el.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty && el.Reason == AcquisitionReason.None)
                    acquiredSubjects.Add((placement, el.SubjectUniqueId));
                if (el.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty or AcquisitionOutcome.Approximate)
                    resolvedDeferredSubjects.Add((placement, el.SubjectUniqueId));
                else if (el.Outcome == AcquisitionOutcome.Deferred)
                    hasRemainingDeferred = true;
            }
            mergedSources.Add(new PlacedSourceSnapshot(
                i, kindByPlacement[placement], placement, docKeyByPlacement[placement], elements,
                linkIdByPlacement.TryGetValue(placement, out var lid) ? lid : null,
                nameByPlacement.TryGetValue(placement, out var nm) ? nm : null,
                sdkSourceByPlacement.TryGetValue(placement, out var sdk) ? sdk : null));
        }

        // Drop stale Approximate gaps once Acquired, and drop stale Deferred subject gaps once read (Acquired/Empty/Approximate).
        // A placement's deferral gap is dropped only with zero remaining deferred elements, when its own capture's searched
        // boxes that defer on that placement exist and clean (non-deferring) boxes cover each of them and the gap's own
        // extent. With no deferring box there is nothing to prove replaced: a gap is never its own proof, and a disjoint
        // clean capture never clears it.
        var cleanBoxes = searches.SelectMany(s => s.SearchedBoxes())
            .Where(sb => !sb.Omissions.Any(o => o.Reason == CoverageReason.Deferred)).ToList();
        bool Covered(Aabb box, SearchedBox deferring) => SpaceCoverage.Cover(baseBasis, cleanBoxes,
            new CoverageAsk(baseBasis, box, deferring.Detail, deferring.Rules, AllowDisclosedOmissions: true)).IsCovered;
        bool Superseded(CoverageGap gap, int snapshot) {
            if (hasRemainingDeferred) return false;
            var deferring = snapshots[snapshot].Searches.SelectMany(s => s.SearchedBoxes())
                .Where(sb => sb.Omissions.Any(o => o.Reason == CoverageReason.Deferred && o.Placement == gap.Placement)).ToList();
            return deferring.Count > 0
                && deferring.All(d => Covered(d.Box, d) && (gap.Box is not { } extent || Covered(extent, d)));
        }
        static bool PlacementDeferral(CoverageGap g) => g is { SubjectUniqueId: null, Reason: CoverageReason.Deferred };
        var standing = coverageGaps
            .Where(x => !(x.Gap.SubjectUniqueId is not null
                && ((x.Gap.Reason == CoverageReason.Approximate && acquiredSubjects.Contains((x.Gap.Placement, x.Gap.SubjectUniqueId)))
                    || (x.Gap.Reason == CoverageReason.Deferred && resolvedDeferredSubjects.Contains((x.Gap.Placement, x.Gap.SubjectUniqueId))))))
            .Where(x => !(PlacementDeferral(x.Gap) && Superseded(x.Gap, x.Snapshot)))
            .Select(x => x.Gap)
            .ToArray();
        // What still stands stays one counted deferral gap per placement: the captures' counts add (an upper bound, since
        // two captures may defer one element) and their extents unite, so the picture never under-reports a deferral.
        if (SpaceCoverage.DeferredCount(standing) > int.MaxValue)
            return Fail(SpaceReplayGapKind.InvalidSnapshot,
                $"The composed captures defer more elements than a coverage count can carry ({int.MaxValue}).");
        var mergedCoverage = standing.Where(g => !PlacementDeferral(g)).Distinct()
            .Concat(SpaceCoverage.CollapseDeferrals(standing.Where(PlacementDeferral))).ToArray();

        var idSeed = string.Join("|", snapshots.Select(s => s.ObservationId ?? string.Empty));
        var obsId = string.IsNullOrWhiteSpace(composedObservationId)
            ? SpaceGeometryChunkCodec.ComputeSha256Hex(Encoding.UTF8.GetBytes(idSeed))
            : composedObservationId!;

        var mergedFocusReadings = focusReadings.Count > 0
            ? focusReadings.Values
                .OrderBy(f => f.Subject.Placement.HostDocumentKey, StringComparer.Ordinal)
                .ThenBy(f => f.Subject.Placement.LinkUniqueId ?? string.Empty, StringComparer.Ordinal)
                .ThenBy(f => f.Subject.SubjectUniqueId, StringComparer.Ordinal)
                .ToArray()
            : null;

        var composed = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion, obsId, latestObservedAt, baseRuleVersion,
            SpatialEvidence.HostInternalFt, baseBasis, searches, mergedCoverage,
            mergedSources, chunksBySha.Values.ToArray(), mergedLevels, mergedFocusReadings);
        return new(composed, null);
    }

    private static PlacedElementRef MergeElementOutcome(PlacedElementRef prev, PlacedElementRef next) {
        static int ComposeRank(AcquisitionOutcome o) => o switch {
            AcquisitionOutcome.Failed => 0,
            AcquisitionOutcome.Partial => 1,
            AcquisitionOutcome.Acquired => 2,
            AcquisitionOutcome.Empty => 3,
            AcquisitionOutcome.Approximate => 4,
            AcquisitionOutcome.Deferred => 5,
            _ => 6
        };
        var cmp = ComposeRank(next.Outcome).CompareTo(ComposeRank(prev.Outcome));
        return cmp < 0 || (cmp == 0 && prev.ChunkSha256 is null && next.ChunkSha256 is not null) ? next : prev;
    }
}
