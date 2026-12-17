using System.Text;

namespace Pe.Space;

/// <summary>Outcome of composing multiple compatible <see cref="SpaceObservationSnapshot" />s into one multi-region snapshot.</summary>
public sealed record SpaceSnapshotComposeResult(SpaceObservationSnapshot? Snapshot, SpaceReplayGap? Gap);

public static partial class SpaceReplay {
    /// <summary>
    ///     Composes compatible <see cref="SpaceObservationSnapshot" />s taken at the exact same host document,
    ///     opening fence, revision, rule version, source set, placement transforms, and open worksets into one
    ///     multi-region snapshot preserving every exact constituent <see cref="SearchedRegion" />.
    ///     Refuses incompatible bases, transforms, worksets, or conflicting chunk metadata.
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

        static bool HasRequiredFields(SpaceObservationSnapshot? s) =>
            s is not null && s.Region is not null && s.SchemaVersion == SpaceReplayProtocol.SchemaVersion
            && s.Frame == SpatialEvidence.HostInternalFt && !string.IsNullOrWhiteSpace(s.Region.HostDocumentKey)
            && s.Region.Sources is not null && s.Region.Omissions is not null && s.Region.Rules is not null;

        if (snapshots is null || snapshots.Count == 0)
            return Fail(SpaceReplayGapKind.InvalidSnapshot, "At least one observation snapshot is required for composition.");

        var first = snapshots[0];
        if (!HasRequiredFields(first))
            return Fail(SpaceReplayGapKind.InvalidSnapshot, "Snapshot 0 is missing required schema, frame, or searched region fields.");

        if (snapshots.Count == 1) return new(first, null);

        var baseRegion = first.Region;
        var baseRuleVersion = string.IsNullOrWhiteSpace(first.RuleVersion)
            ? SpaceReplayProtocol.DefaultRuleVersion
            : first.RuleVersion;

        var constituentRegions = new List<SearchedRegion>();
        var omissions = new List<Omission>();
        var coverageGaps = new List<CoverageGap>();
        var chunksBySha = new Dictionary<string, GeometryChunkRef>(StringComparer.OrdinalIgnoreCase);
        var shaByKey = new Dictionary<ObservationKey, string>();

        var placementOrder = baseRegion.Sources.Select(s => s.Placement).ToList();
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
            if (!HasRequiredFields(snap))
                return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} is missing required schema, frame, or searched region fields.");

            var r = snap.Region;
            if (r.HostDocumentKey != baseRegion.HostDocumentKey)
                return Fail(SpaceReplayGapKind.OtherDocument,
                    $"Snapshot {sIdx} targets document '{r.HostDocumentKey}', expected '{baseRegion.HostDocumentKey}'.",
                    RegionGap.OtherDocument);
            if (r.Fence != baseRegion.Fence)
                return Fail(SpaceReplayGapKind.OtherOpening,
                    $"Snapshot {sIdx} targets a different opening fence than snapshot 0.",
                    RegionGap.OtherOpening);
            if (r.Revision != baseRegion.Revision)
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} revision {r.Revision} does not match snapshot 0 revision {baseRegion.Revision}.",
                    RegionGap.IncompleteInterval);
            var ruleVersion = string.IsNullOrWhiteSpace(snap.RuleVersion)
                ? SpaceReplayProtocol.DefaultRuleVersion
                : snap.RuleVersion;
            if (ruleVersion != baseRuleVersion)
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} rule version '{ruleVersion}' does not match '{baseRuleVersion}'.",
                    RegionGap.IncompleteInterval);
            if (!SourceObservations.SameSources(r.Sources, baseRegion.Sources))
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} sources, transforms, availability, worksets, or revisions do not match snapshot 0.",
                    RegionGap.IncompleteInterval);
            if (r.Rules.Representation != baseRegion.Rules.Representation)
                return Fail(SpaceReplayGapKind.BroaderRules,
                    $"Snapshot {sIdx} representation '{r.Rules.Representation}' does not match '{baseRegion.Rules.Representation}'.",
                    RegionGap.BroaderRules);

            if (snap.ObservedAt > latestObservedAt) latestObservedAt = snap.ObservedAt;
            mergedLevels ??= snap.Levels;

            foreach (var sub in snap.Regions is { Count: > 0 } ? snap.Regions : [r]) {
                if (ValidateConstituentRegion(sub, baseRegion, $"Snapshot {sIdx}", checkContainedInBase: false) is { } subGap)
                    return new(null, subGap);
                constituentRegions.Add(sub);
                omissions.AddRange(sub.Omissions);
            }
            omissions.AddRange(r.Omissions);
            if (snap.Coverage is not null) coverageGaps.AddRange(snap.Coverage);

            foreach (var chunk in snap.Chunks ?? []) {
                if (string.IsNullOrWhiteSpace(chunk.Sha256))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} contains a chunk with empty SHA-256.");
                var sha = chunk.Sha256.ToLowerInvariant();
                if (chunksBySha.TryGetValue(sha, out var existingChunk)) {
                    if (existingChunk.ByteLength != chunk.ByteLength
                        || existingChunk.Key != chunk.Key
                        || existingChunk.Precision != chunk.Precision
                        || existingChunk.RowCount != chunk.RowCount
                        || existingChunk.TriangleCount != chunk.TriangleCount
                        || existingChunk.HasCurves != chunk.HasCurves
                        || existingChunk.FormatVersion != chunk.FormatVersion)
                        return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Conflicting chunk metadata for digest '{sha}'.", chunkSha: sha);
                } else {
                    if (shaByKey.TryGetValue(chunk.Key, out var otherSha) && !string.Equals(otherSha, sha, StringComparison.OrdinalIgnoreCase))
                        return Fail(SpaceReplayGapKind.InvalidSnapshot,
                            $"ObservationKey '{chunk.Key.SourceDocumentKey}/{chunk.Key.UniqueId}' maps to conflicting chunk digests '{otherSha}' and '{sha}'.",
                            chunkSha: sha);
                    chunksBySha[sha] = chunk;
                    shaByKey[chunk.Key] = sha;
                }
            }

            var snapSources = snap.Sources ?? [];
            if (snapSources.Count != baseRegion.Sources.Count)
                return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} source count ({snapSources.Count}) does not match region source count ({baseRegion.Sources.Count}).");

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

                foreach (var el in src.Elements ?? []) {
                    if (string.IsNullOrWhiteSpace(el.SubjectUniqueId))
                        return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} has empty SubjectUniqueId.", placement: src.Placement);
                    if (bySubject.TryGetValue(el.SubjectUniqueId, out var prev)) {
                        if (prev.ElementId != el.ElementId)
                            return Fail(SpaceReplayGapKind.InvalidSnapshot,
                                $"Conflicting ElementId for '{el.SubjectUniqueId}' on placement '{FormatPlacement(src.Placement)}'.",
                                placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);
                        if (prev.Outcome == AcquisitionOutcome.Acquired && el.Outcome == AcquisitionOutcome.Acquired
                            && !string.Equals(prev.ChunkSha256, el.ChunkSha256, StringComparison.OrdinalIgnoreCase))
                            return Fail(SpaceReplayGapKind.InvalidSnapshot,
                                $"Conflicting chunk digest for '{el.SubjectUniqueId}' on placement '{FormatPlacement(src.Placement)}'.",
                                chunkSha: el.ChunkSha256, placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                        var chosen = SpatialEvidenceRules.OutcomeSeverity(el.Outcome) < SpatialEvidenceRules.OutcomeSeverity(prev.Outcome) ? el : prev;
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

        var boxes = constituentRegions.Select(r => r.Reach).ToArray();
        var unionReach = boxes.Aggregate(Aabb.Empty, static (acc, b) => acc.Union(b));

        var commonSources = constituentRegions.Select(r => r.Rules.Sources)
            .Aggregate((a, b) => a.Where(b.Contains).Distinct().ToArray());
        var commonKinds = constituentRegions.Select(r => r.Rules.Kinds)
            .Aggregate((a, b) => a.Where(b.Contains).Distinct().ToArray());
        // An empty Categories/Layers list means unrestricted, so disjoint restrictions must never collapse to [].
        var restrictedCategories = constituentRegions.Select(r => r.Rules.Categories).Where(c => c.Count > 0).ToList();
        IReadOnlyList<string> commonCategories = restrictedCategories.Count == 0
            ? []
            : restrictedCategories.Aggregate((a, b) => a.Where(c => b.Contains(c, StringComparer.OrdinalIgnoreCase))
                .Distinct(StringComparer.OrdinalIgnoreCase).ToArray());
        if (restrictedCategories.Count > 0 && commonCategories.Count == 0)
            return Fail(SpaceReplayGapKind.BroaderRules, "Constituent regions restrict to disjoint categories.", RegionGap.BroaderRules);
        var restrictedLayers = constituentRegions.Select(r => r.Rules.Layers).Where(l => l.Count > 0).ToList();
        if (restrictedLayers.Any(l => !l.SequenceEqual(restrictedLayers[0])))
            return Fail(SpaceReplayGapKind.BroaderRules, "Constituent regions restrict to different layers.", RegionGap.BroaderRules);
        IReadOnlyList<string> commonLayers = restrictedLayers.Count == 0 ? [] : restrictedLayers[0];
        var commonExclusions = constituentRegions.SelectMany(r => r.Rules.Exclusions).Distinct().ToArray();
        // Regions is the sole coverage authority once composed: one reach box per constituent keeps the summary
        // Region structurally non-covering (CoversBox needs exactly one box), so a caller that drops Regions gets a Gap.
        IReadOnlyList<IReadOnlyList<double>> summaryReach =
            boxes.Select(b => (IReadOnlyList<double>)BoxCoverage.BoxCorners(b)).ToArray();

        var summaryRules = new Resolved(
            commonSources, commonCategories, commonKinds, commonLayers, commonExclusions,
            unionReach, summaryReach, baseRegion.Rules.Representation,
            constituentRegions.All(r => r.Rules.AcquisitionRequested));
        var summaryRegion = new SearchedRegion(
            baseRegion.HostDocumentKey, baseRegion.Fence, baseRegion.Revision,
            unionReach, summaryRules, omissions.Distinct().ToArray(), baseRegion.Sources);

        var mergedSources = new List<PlacedSourceSnapshot>(placementOrder.Count);
        for (var i = 0; i < placementOrder.Count; i++) {
            var placement = placementOrder[i];
            var elements = mergedElementsByPlacement[placement].Values
                .OrderBy(e => e.SubjectUniqueId, StringComparer.Ordinal)
                .ToArray();
            mergedSources.Add(new PlacedSourceSnapshot(
                i, kindByPlacement[placement], placement, docKeyByPlacement[placement], elements,
                linkIdByPlacement.TryGetValue(placement, out var lid) ? lid : null,
                nameByPlacement.TryGetValue(placement, out var nm) ? nm : null,
                sdkSourceByPlacement.TryGetValue(placement, out var sdk) ? sdk : null));
        }

        var idSeed = string.Join("|", snapshots.Select(s => s.ObservationId ?? string.Empty));
        var obsId = string.IsNullOrWhiteSpace(composedObservationId)
            ? SpaceGeometryChunkCodec.ComputeSha256Hex(Encoding.UTF8.GetBytes(idSeed))
            : composedObservationId!;

        var composed = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion, obsId, latestObservedAt, baseRuleVersion,
            SpatialEvidence.HostInternalFt, summaryRegion, coverageGaps.Distinct().ToArray(),
            mergedSources, chunksBySha.Values.ToArray(), constituentRegions, mergedLevels);
        return new(composed, null);
    }
}
