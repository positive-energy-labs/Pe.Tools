using System.Diagnostics;
using Pe.Shared.RevitData;

namespace Pe.Space;

/// <summary>Single owner of outcome severity, coverage-gap mapping, acquisition deduplication, and Handle construction
/// shared by <c>Pe.Space</c> replay/scene projection and <c>Pe.Revit.Space</c> live acquisition.</summary>
internal static class SpatialEvidenceRules {
    internal static int OutcomeSeverity(AcquisitionOutcome outcome) => outcome switch {
        AcquisitionOutcome.Failed => 0,
        AcquisitionOutcome.Partial => 1,
        AcquisitionOutcome.Deferred => 2,
        AcquisitionOutcome.Approximate => 3,
        AcquisitionOutcome.Acquired => 4,
        AcquisitionOutcome.Empty => 5,
        _ => 6
    };

    internal static CoverageReason? ToCoverageReason(AcquisitionOutcome outcome) => outcome switch {
        AcquisitionOutcome.Partial => CoverageReason.PartialGeometry,
        AcquisitionOutcome.Failed => CoverageReason.FailedGeometry,
        AcquisitionOutcome.Deferred => CoverageReason.Deferred,
        AcquisitionOutcome.Approximate => CoverageReason.Approximate,
        _ => null
    };

    internal static Acquisition[] DeduplicateAcquisitions(IEnumerable<Acquisition> acquisitions) => acquisitions
        .GroupBy(a => (a.Placement, a.SubjectUniqueId))
        .Select(g => g.OrderBy(a => OutcomeSeverity(a.Outcome)).First())
        .ToArray();

    internal static Handle BuildHandle(string documentKey, Placement placement, long? linkInstanceId, PrimRow row) => new(
        documentKey, row.ElementId, row.UniqueId, linkInstanceId, row.Category, row.Kind,
        row.Layer, row.Extrusion, row.HeightRole, placement.LinkUniqueId);
}

public static partial class SpaceReplay {
    internal sealed record PlacedElementData(
        PlacedElementRef Ref,
        int RowStart,
        int RowCount,
        int TriStart,
        int TriCount,
        Aabb? PlacedBox
    );

    internal sealed record ReplayedSource(
        int Index,
        SourceKind Kind,
        Placement Placement,
        string DocumentKey,
        PrimRow[] Rows,
        int[] RowTriOffsets,
        Triangle3[] Triangles,
        IReadOnlyList<PlacedElementData> Elements,
        long? LinkInstanceId = null
    ) {
        internal Handle HandleFor(PrimRow row) =>
            SpatialEvidenceRules.BuildHandle(this.DocumentKey, this.Placement, this.LinkInstanceId, row);
    }

    internal readonly record struct ContainmentCheckResult(
        PointContainmentVerdict Verdict,
        SubjectExclusion? Subject,
        Handle? Handle,
        string? Reason,
        double BurialDepthFt = 0
    );

    internal sealed class ReplayContext(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> sources,
        List<Acquisition> acquisitions,
        Stopwatch clock,
        CancellationToken cancellation
    ) {
        internal SpaceObservationSnapshot Snapshot { get; } = snapshot;
        internal SpaceReplayProvenance Provenance { get; } = provenance;
        internal SearchedRegion Region => this.Snapshot.Region;
        internal IReadOnlyList<SearchedRegion> EffectiveRegions { get; } = effectiveRegions;
        internal List<ReplayedSource> Sources { get; } = sources;
        internal List<Acquisition> Acquisitions { get; } = acquisitions;
        internal Stopwatch Clock { get; } = clock;
        internal CancellationToken Cancellation { get; } = cancellation;

        internal SpaceReplayResponse Gap(
            SpaceReplayGapKind kind,
            string reason,
            RegionGap? regionGap = null,
            string? chunkSha = null,
            Placement? placement = null,
            string? subjectUniqueId = null,
            Aabb? neededBox = null
        ) => MakeGap(this.Provenance, this.Clock, kind, reason, regionGap, chunkSha, placement, subjectUniqueId, neededBox);

        internal SpaceReplayResponse Answered(
            RouteAnswer? route = null,
            SweepAnswer? clearance = null,
            PointContainmentAnswer? containment = null,
            CorridorQueryAnswer? corridor = null,
            CensusAnswer? census = null,
            SliceAnswer? slice = null,
            ProbeAnswer? probe = null,
            SweepAnswer? sweep = null,
            SceneReplayAnswer? scene = null
        ) => new(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            this.Provenance,
            Route: route,
            Clearance: clearance,
            Containment: containment,
            Corridor: corridor,
            Census: census,
            Slice: slice,
            Probe: probe,
            Sweep: sweep,
            Scene: scene,
            ReplayMs: this.Clock.Elapsed.TotalMilliseconds);

        internal bool TryParseFilter(FilterRequest? req, out Filter filter, out SpaceReplayResponse? error) {
            if (SpaceReplay.TryParseFilter(req, out filter, out var err)) {
                error = null;
                return true;
            }
            error = this.Gap(SpaceReplayGapKind.UnsupportedQuestion, err!);
            return false;
        }

        internal List<ReplayedSource> ActiveSources(Filter filter) =>
            this.Sources.Where(s => filter.Wants(s.Kind)).ToList();

        internal Resolved BuildAskedRules(Filter filter, Aabb scope, IReadOnlyList<Vec3[]>? reachPolys = null) {
            var sources = filter.Sources ?? this.Sources.Select(s => s.Kind).Distinct().ToArray();
            var kinds = filter.Kinds ?? [PrimKind.Solid, PrimKind.Mesh];
            IReadOnlyList<IReadOnlyList<double>> reach = reachPolys is { Count: > 0 }
                ? reachPolys.Select(poly => (IReadOnlyList<double>)poly.SelectMany(v => v.ToArray()).ToArray()).ToArray()
                : [BoxCoverage.BoxCorners(scope)];
            return new Resolved(
                sources,
                filter.Categories ?? [],
                kinds,
                filter.Layers ?? [],
                filter.Exclusions ?? [],
                scope,
                reach,
                SpaceRepresentations.NativeMesh,
                AcquisitionRequested: true);
        }

        internal SpatialEvidence BuildEvidence(Aabb askedReach, Resolved queryResolved, IReadOnlyList<Acquisition>? acquisitions = null) {
            var region = this.Region;
            var queryRegion = new SearchedRegion(
                region.HostDocumentKey,
                region.Fence,
                region.Revision,
                askedReach,
                queryResolved with { Categories = [] },
                [],
                region.Sources);
            return new SpatialEvidence(
                region.HostDocumentKey,
                region.Revision,
                this.Snapshot.ObservedAt,
                SpatialEvidence.HostInternalFt,
                queryResolved,
                region.Sources,
                acquisitions ?? this.Acquisitions,
                []) {
                SearchedRegion = queryRegion,
                Reused = true,
                ObservationId = this.Snapshot.ObservationId
            };
        }

        internal SpaceReplayResponse? VerifyCoverage(Aabb askedReach, Resolved askedRules) {
            var region = this.Region;
            var asked = new SearchedRegion(
                region.HostDocumentKey, region.Fence, region.Revision,
                askedReach, askedRules, [], region.Sources);

            if (this.EffectiveRegions.CoverageGap(asked) is { } regionGap) {
                var (kind, reason) = regionGap switch {
                    RegionGap.OtherDocument => (SpaceReplayGapKind.OtherDocument, "Question targets a different document than the persisted observation."),
                    RegionGap.OtherOpening => (SpaceReplayGapKind.OtherOpening, "Question targets a different opening fence than the persisted observation."),
                    RegionGap.OutsideReach => (SpaceReplayGapKind.OutsideReach, "Requested reach crosses outside the observation's proven searched region."),
                    RegionGap.BroaderRules => (SpaceReplayGapKind.BroaderRules, "Requested rules or representation exceed what the persisted observation captured."),
                    RegionGap.Omitted => (SpaceReplayGapKind.Omitted, "Persisted observation has an intersecting, unlocated, or partial-geometry omission."),
                    RegionGap.IncompleteInterval => (SpaceReplayGapKind.IncompatibleRevision, "Persisted observation lacks matching complete source basis."),
                    _ => (SpaceReplayGapKind.InvalidSnapshot, $"Region coverage gap: {regionGap}.")
                };
                return this.Gap(kind, reason, regionGap, neededBox: regionGap == RegionGap.OutsideReach ? askedReach : null);
            }

            if (region.HasWithholdingOmission(askedReach)) {
                return this.Gap(SpaceReplayGapKind.Omitted,
                    "Persisted observation has an intersecting, unlocated, or partial-geometry omission.",
                    RegionGap.Omitted);
            }

            // Refuse any snapshot-level coverage gap that isn't explicitly proven located strictly outside askedReach.
            if (this.Snapshot.Coverage is { Count: > 0 } coverageGaps) {
                var allOmissions = this.EffectiveRegions.SelectMany(r => r.Omissions).Concat(region.Omissions).ToArray();
                foreach (var cg in coverageGaps) {
                    var boundedOutside = cg.SubjectUniqueId is not null
                        && cg.Reason is not (CoverageReason.PartialGeometry or CoverageReason.SourceUnread or CoverageReason.Nested)
                        && allOmissions.Where(o => o.Placement == cg.Placement && o.SubjectUniqueId == cg.SubjectUniqueId)
                            is var matching && matching.Any()
                        && matching.All(o => o.Box is { } b && !b.Overlaps(askedReach));
                    if (!boundedOutside) {
                        return this.Gap(SpaceReplayGapKind.Omitted,
                            $"Persisted observation records coverage gap ({cg.Reason}, count={cg.Count}) on placement '{FormatPlacement(cg.Placement)}'.",
                            RegionGap.Omitted, placement: cg.Placement, subjectUniqueId: cg.SubjectUniqueId);
                    }
                }
            }

            // Refuse any non-acquired/non-empty placed element whose extent is unknown or overlaps askedReach.
            foreach (var src in this.Sources) {
                foreach (var el in src.Elements) {
                    if (el.Ref.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty && el.Ref.Reason == AcquisitionReason.None)
                        continue;
                    if (el.Ref.Outcome == AcquisitionOutcome.Partial || el.PlacedBox is not { } box || box.Overlaps(askedReach)) {
                        return this.Gap(SpaceReplayGapKind.Omitted,
                            $"Element '{el.Ref.SubjectUniqueId}' in placement '{FormatPlacement(src.Placement)}' has incomplete acquisition ({el.Ref.Outcome}/{el.Ref.Reason}).",
                            RegionGap.Omitted, placement: src.Placement, subjectUniqueId: el.Ref.SubjectUniqueId);
                    }
                }
            }

            return null;
        }

        internal ContainmentCheckResult ClassifyPoints(List<ReplayedSource> activeSources, Filter filter, Vec3[] points) {
            SubjectExclusion? unknownSubject = null;
            Handle? unknownHandle = null;
            string? unknownReason = null;

            foreach (var src in activeSources) {
                for (var r = 0; r < src.Rows.Length; r++) {
                    this.Cancellation.ThrowIfCancellationRequested();
                    var row = src.Rows[r];
                    if (!filter.Wants(row, src.DocumentKey, src.Placement)) continue;

                    var overlapsAny = false;
                    for (var p = 0; p < points.Length; p++) {
                        if (row.Box.Contains(points[p])) { overlapsAny = true; break; }
                    }
                    if (!overlapsAny) continue;

                    var faces = new ArraySegment<Triangle3>(src.Triangles, src.RowTriOffsets[r], row.Triangles);
                    var subject = new SubjectExclusion(src.DocumentKey, src.Placement, row.UniqueId);
                    var handle = src.HandleFor(row);

                    foreach (var point in points) {
                        if (!row.Box.Contains(point)) continue;
                        var classification = ClosedSolid.Classify(faces, point, row.Kind, coverageComplete: true);
                        if (classification == Containment.Inside) {
                            // ClosedSolid.Classify guarantees PointTriangle(point, tri) > 1e-9 for every face,
                            // so the nearest-boundary burial depth is strictly positive.
                            var depth = double.MaxValue;
                            var arr = faces.Array!;
                            var end = faces.Offset + faces.Count;
                            for (var i = faces.Offset; i < end; i++) {
                                var d = Geom.PointTriangle(point, arr[i]);
                                if (d < depth) depth = d;
                            }
                            return new ContainmentCheckResult(PointContainmentVerdict.Inside, subject, handle,
                                $"Point lies inside closed solid '{row.UniqueId}'.", depth);
                        }
                        if (classification == Containment.Unknown && unknownReason is null) {
                            unknownSubject = subject;
                            unknownHandle = handle;
                            unknownReason = row.Kind != PrimKind.Solid
                                ? $"Point lies within non-solid {row.Kind} bounds of '{row.UniqueId}'."
                                : $"Solid '{row.UniqueId}' is open, on-boundary, or non-manifold at the queried point.";
                        }
                    }
                }
            }

            return unknownReason is not null
                ? new ContainmentCheckResult(PointContainmentVerdict.Unknown, unknownSubject, unknownHandle, unknownReason)
                : new ContainmentCheckResult(PointContainmentVerdict.Outside, null, null, null);
        }
    }

    internal static bool TryParseFilter(FilterRequest? req, out Filter filter, out string? error) {
        error = null;
        if (req?.UnknownFields() is { Count: > 0 } extra) {
            filter = Filter.Default;
            error = $"Unknown filter field(s): {string.Join(", ", extra)}.";
            return false;
        }
        try {
            filter = req?.ToFilter() ?? Filter.Default;
            return true;
        } catch (Exception ex) {
            filter = Filter.Default;
            error = $"Invalid filter: {ex.Message}";
            return false;
        }
    }

    internal static SpaceReplayProvenance BuildProvenance(
        SpaceObservationSnapshot? snapshot,
        string? expectedDocumentKey = null,
        DocumentOpenFence? expectedFence = null,
        long? expectedRevision = null
    ) => new(
        snapshot?.ObservationId ?? string.Empty,
        snapshot?.ObservedAt ?? default,
        snapshot?.Region?.HostDocumentKey ?? expectedDocumentKey ?? string.Empty,
        snapshot?.Region?.Fence ?? expectedFence ?? new DocumentOpenFence(string.Empty, string.Empty, 0),
        snapshot?.Region?.Revision ?? expectedRevision ?? 0,
        string.IsNullOrWhiteSpace(snapshot?.RuleVersion) ? SpaceReplayProtocol.DefaultRuleVersion : snapshot!.RuleVersion,
        snapshot?.SchemaVersion ?? 0,
        snapshot?.Region?.Sources ?? []);

    internal static SpaceReplayResponse MakeGap(
        SpaceReplayProvenance provenance,
        Stopwatch clock,
        SpaceReplayGapKind kind,
        string reason,
        RegionGap? regionGap = null,
        string? chunkSha = null,
        Placement? placement = null,
        string? subjectUniqueId = null,
        Aabb? neededBox = null
    ) => new(
        SpaceReplayProtocol.SchemaVersion,
        SpaceReplayStatus.Gap,
        provenance,
        new SpaceReplayGap(kind, reason, regionGap, chunkSha, placement, subjectUniqueId,
            neededBox is { } box ? SpaceReplayGap.AcquirableBox(box) : null),
        ReplayMs: clock.Elapsed.TotalMilliseconds);

    /// <summary>Validates one constituent <see cref="SearchedRegion" /> against the base snapshot region.
    /// Shared by <see cref="Compose" /> and replay execution.</summary>
    internal static SpaceReplayGap? ValidateConstituentRegion(
        SearchedRegion? sub,
        SearchedRegion baseRegion,
        string label,
        bool checkContainedInBase
    ) {
        if (sub is null || sub.Sources is null || sub.Omissions is null || sub.Rules is null)
            return new(SpaceReplayGapKind.InvalidSnapshot, $"{label} contains an invalid constituent region.");
        if (sub.HostDocumentKey != baseRegion.HostDocumentKey)
            return new(SpaceReplayGapKind.OtherDocument, $"{label} constituent region targets another document.", RegionGap.OtherDocument);
        if (sub.Fence != baseRegion.Fence)
            return new(SpaceReplayGapKind.OtherOpening, $"{label} constituent region targets another opening.", RegionGap.OtherOpening);
        if (sub.Revision != baseRegion.Revision || !SourceObservations.SameSources(sub.Sources, baseRegion.Sources))
            return new(SpaceReplayGapKind.IncompatibleRevision, $"{label} constituent region sources, transforms, worksets, or revision do not match.", RegionGap.IncompleteInterval);
        if (checkContainedInBase && !baseRegion.Reach.Contains(sub.Reach))
            return new(SpaceReplayGapKind.InvalidSnapshot, "Constituent region reach exceeds primary snapshot bounding reach.");
        return null;
    }

    internal static bool TryResolveBoxRegion(Region? region, out Aabb box, out string? error) {
        box = default;
        error = null;
        if (region is null) { error = "Region is required."; return false; }
        if (!string.Equals(region.Kind, "box", StringComparison.OrdinalIgnoreCase)) {
            error = $"Offline replay requires an explicit 'box' region (got '{region.Kind}').";
            return false;
        }
        if (!TryReadBox(region.Box, out box, strict: true)) {
            error = "Region box needs six finite ordered bounds with positive extent.";
            return false;
        }
        return true;
    }

    internal static bool TryReadBox(double[]? raw, out Aabb box, bool strict = true) {
        box = default;
        if (raw is not { Length: 6 } || !raw.All(ValidCoord)) return false;
        if (strict ? (raw[0] >= raw[3] || raw[1] >= raw[4] || raw[2] >= raw[5])
            : (raw[0] > raw[3] || raw[1] > raw[4] || raw[2] > raw[5]))
            return false;
        box = new Aabb(raw[0], raw[1], raw[2], raw[3], raw[4], raw[5]);
        return true;
    }

    internal static bool TryReadPoint(double[]? p, out Vec3 result) {
        result = default;
        if (p is not { Length: 3 } || !ValidCoord(p[0]) || !ValidCoord(p[1]) || !ValidCoord(p[2])) return false;
        result = new Vec3(p[0], p[1], p[2]);
        return true;
    }

    internal static bool TryReadPoints(double[][] raw, out Vec3[] points) {
        points = new Vec3[raw.Length];
        for (var i = 0; i < raw.Length; i++) {
            if (!TryReadPoint(raw[i], out points[i])) return false;
        }
        return true;
    }

    internal static bool ValidCoord(double v) => !double.IsNaN(v) && !double.IsInfinity(v) && Math.Abs(v) <= 1e7;
    internal static bool IsPositive(double v) => ValidCoord(v) && v > 1e-8;
    internal static bool IsNonNegative(double v) => ValidCoord(v) && v >= 0;

    internal static string FormatPlacement(Placement p) =>
        p.LinkUniqueId is null ? $"host:{p.HostDocumentKey}" : $"link:{p.HostDocumentKey}/{p.LinkUniqueId}";
}
