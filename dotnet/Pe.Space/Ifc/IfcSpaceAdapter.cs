using System.Diagnostics;
using Pe.Shared.RevitData;

namespace Pe.Space.Ifc;

/// <summary>One optional host-document element (e.g. a Revit focus duct) combined alongside direct-IFC link geometry.</summary>
public sealed record IfcHostElement(
    long ElementId,
    string UniqueId,
    string Category,
    PrimKind Kind,
    Triangle3[] LocalTriangles,
    string VersionGuid,
    long? CategoryId = null,
    HeightRole HeightRole = HeightRole.None,
    SceneRun? Run = null,
    SceneOrientedBox? OrientedBox = null
);

/// <summary>Revit-owned host document context for building a scoped <see cref="SpaceObservationSnapshot" />.</summary>
public sealed record IfcHostBinding(
    string HostDocumentKey,
    DocumentOpenFence HostFence,
    long HostRevision,
    string HostVersion,
    DateTime ObservedAt,
    string HostName = "host",
    string HostOpenWorksets = "",
    string HostSdkSource = "local",
    IReadOnlyList<IfcHostElement>? HostElements = null,
    SceneLevels? Levels = null,
    IReadOnlyList<FocusReading>? FocusReadings = null
);

/// <summary>Revit-owned identity, version, and rigid placement of ONE linked IFC instance in the host document.
/// Kept strictly distinct from IFC file digest, IFC GlobalId, and IFC length units.</summary>
public sealed record IfcLinkPlacementBinding(
    string LinkUniqueId,
    long LinkInstanceId,
    string LinkDocumentKey,
    string LinkRevitVersion,
    long LinkChangeRevision,
    DocumentOpenFence LinkFence,
    Frame3 ToHost,
    string LinkName = "ifc-link",
    string OpenWorksets = "",
    string? LinkSdkSource = null
);

/// <summary>Explicit native-fallback assessment for one parsed IFC source.</summary>
public sealed record IfcFallbackAssessment(
    bool CanUseDirectIfcForExploration,
    bool CoverageComplete,
    bool GeometryExact,
    bool CanAuthorizeNativeClearanceOrWrite,
    bool NeedsNativeFallbackForFullCoverage,
    IReadOnlyList<string> Reasons
);

/// <summary>Result of adapting a parsed IFC source and Revit link placements into existing <c>Pe.Space</c> contracts
/// (<see cref="SpaceObservationSnapshot" /> + content-addressed <c>PESG</c> v1 chunks).</summary>
public sealed record IfcScopedSnapshot(
    SpaceObservationSnapshot Snapshot,
    IReadOnlyDictionary<string, byte[]> Chunks,
    IfcSourceIdentity SourceIdentity,
    IfcFallbackAssessment Fallback,
    int ScopedElementPlacements,
    int DistinctChunksEncoded,
    int SharedChunkReferences,
    long ChunkBytesTotal,
    double EncodeMs
);

/// <summary>
///     Thin integration adapter feeding source-local <c>PESG</c> v1 chunks from <see cref="IfcFastReader" />
///     into existing <see cref="SpaceReplay" /> and <see cref="SceneProjector" /> contracts.
///     - Never introduces a second chunk format, geometry engine, or permanent disk cache.
///     - Keeps IFC file SHA-256, IFC GlobalId (<c>ifc:&lt;GlobalId&gt;</c>), and IFC length unit distinct from Revit
///       ElementIds (<c>0</c>), Revit UniqueIds, Revit link VersionGuids, and Revit link placements.
///     - Repeated/rotated/reflected placements of the same IFC link share identical source-local <c>PESG</c> chunks.
///     - Tags snapshots as <see cref="UnverifiedRuleVersion" /> and never authorizes native clearance or writes.
///     - Records every unsupported shape, omission, and face approximation so <see cref="SpaceReplay" /> never reports
///       CLEAR through missing geometry while <see cref="SceneProjector" /> remains usable with honest completeness.
/// </summary>
public static class IfcSpaceAdapter {
    /// <summary>Distinct rule version marking unverified direct-IFC exploration snapshots (never native <c>space-replay/1</c>).</summary>
    public const string UnverifiedRuleVersion = "ifc-direct-unverified/1";

    /// <summary>Prefix on every IFC element's <c>SubjectUniqueId</c> so an IFC GlobalId is never mistaken for a Revit UniqueId.</summary>
    public const string SubjectPrefix = "ifc:";

    /// <summary>Prefix on every IFC chunk's <c>ObservationKey.VersionGuid</c>, binding source geometry to raw IFC bytes.</summary>
    public const string SourceVersionPrefix = "ifc-sha256:";

    /// <summary>Prefix on every IFC <c>DocumentBasisRef.Source</c> so unverified IFC sources never match native Revit sources in <c>SameSources</c>.</summary>
    public const string UnverifiedBasisSourcePrefix = "ifc-direct-unverified:";

    public static string SubjectIdFor(string globalId) => SubjectPrefix + globalId;
    public static string SourceVersionFor(string fileSha256) => SourceVersionPrefix + fileSha256;

    /// <summary>Evaluates whether direct IFC geometry can be used for exploration and names every reason native fallback is needed.</summary>
    public static IfcFallbackAssessment AssessFallback(IfcReadResult ifc) {
        if (ifc is null) throw new ArgumentNullException(nameof(ifc));
        var reasons = new List<string>();
        if (!ifc.Identity.LengthUnitResolved)
            reasons.Add("IFC file declared no recognised length unit; native Revit fallback is required.");
        if (ifc.MalformedRecords > 0)
            reasons.Add($"IFC file contains {ifc.MalformedRecords} malformed STEP record(s).");
        if (ifc.UnsupportedGeometryCounts.Count > 0) {
            var summary = string.Join(", ", ifc.UnsupportedGeometryCounts.Select(kv => $"{kv.Key}={kv.Value}"));
            reasons.Add($"Unsupported IFC geometry/relations present ({summary}); native Revit fallback is required for full coverage.");
        }
        if (ifc.UnclaimedShapeCount > 0)
            reasons.Add($"{ifc.UnclaimedShapeCount} IFC shape definition(s) belong to unrecognised IFC product classes.");
        if (ifc.ProductsWithUnresolvedPlacement > 0)
            reasons.Add($"{ifc.ProductsWithUnresolvedPlacement} physical product(s) have unresolved IFCLOCALPLACEMENT chains.");
        if (ifc.MalformedProducts > 0)
            reasons.Add($"{ifc.MalformedProducts} physical product(s) had malformed shape definitions.");
        if (ifc.ProductsWithoutTriangles > 0)
            reasons.Add($"{ifc.ProductsWithoutTriangles} physical product(s) with representations yielded zero triangles.");
        if (ifc.DuplicateGlobalIdCount > 0)
            reasons.Add($"{ifc.DuplicateGlobalIdCount} physical product(s) shared duplicate IFC GlobalIds.");
        if (ifc.FacesWithVoidsOuterOnly > 0)
            reasons.Add($"{ifc.FacesWithVoidsOuterOnly} face(s) with inner voids were triangulated from their outer loop only (approximate).");
        if (ifc.FallbackFanNgons > 0)
            reasons.Add($"{ifc.FallbackFanNgons} non-simple polygonal face(s) fell back to approximate fan triangulation.");
        reasons.Add("Direct IFC geometry has not been natively verified against Revit's IFC importer; keep native Revit authoritative for clearance certification and writes.");

        var canExplore = ifc.Identity.LengthUnitResolved
            && (ifc.Elements.Length > 0 || (ifc.UnsupportedGeometryTotal == 0 && ifc.SkippedElements.Length == 0 && ifc.MalformedRecords == 0));

        return new IfcFallbackAssessment(
            CanUseDirectIfcForExploration: canExplore,
            CoverageComplete: ifc.CoverageComplete,
            GeometryExact: ifc.GeometryExact,
            CanAuthorizeNativeClearanceOrWrite: false,
            NeedsNativeFallbackForFullCoverage: !ifc.CoverageComplete || !ifc.GeometryExact,
            Reasons: reasons);
    }

    /// <summary>Builds a scoped <see cref="SpaceObservationSnapshot" /> and shared source-local <c>PESG</c> v1 chunks
    /// covering ONLY <paramref name="hostScopeBoxes" />, avoiding whole-building frame copies.</summary>
    public static IfcScopedSnapshot BuildScopedSnapshot(
        IfcReadResult ifc,
        IfcHostBinding host,
        IReadOnlyList<IfcLinkPlacementBinding> placements,
        IReadOnlyList<Aabb> hostScopeBoxes,
        GeometryCoordinatePrecision precision = GeometryCoordinatePrecision.Float32,
        IDictionary<ObservationKey, EncodedGeometryChunk>? chunkMemo = null,
        string? observationId = null
    ) {
        if (ifc is null) throw new ArgumentNullException(nameof(ifc));
        if (host is null) throw new ArgumentNullException(nameof(host));
        if (placements is not { Count: > 0 })
            throw new ArgumentException("At least one IFC link placement binding is required.", nameof(placements));
        if (hostScopeBoxes is not { Count: > 0 })
            throw new ArgumentException("At least one valid host-feet scope box is required.", nameof(hostScopeBoxes));
        if (string.IsNullOrWhiteSpace(host.HostDocumentKey))
            throw new ArgumentException("HostDocumentKey is required.", nameof(host));
        foreach (var box in hostScopeBoxes) {
            if (!BoxCoverage.IsValid(box))
                throw new ArgumentException("Every host scope box must be finite and ordered.", nameof(hostScopeBoxes));
        }

        var seenLinks = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in placements) {
            if (p is null || string.IsNullOrWhiteSpace(p.LinkUniqueId))
                throw new ArgumentException("Every IFC placement requires a non-empty Revit LinkUniqueId.", nameof(placements));
            if (!seenLinks.Add(p.LinkUniqueId))
                throw new ArgumentException($"Duplicate IFC link placement '{p.LinkUniqueId}'.", nameof(placements));
            if (string.IsNullOrWhiteSpace(p.LinkDocumentKey))
                throw new ArgumentException("Every IFC placement requires a non-empty LinkDocumentKey.", nameof(placements));
            if (!p.ToHost.IsRigid)
                throw new ArgumentException($"IFC link placement '{p.LinkUniqueId}' transform is not rigid.", nameof(placements));
        }

        var clock = Stopwatch.StartNew();
        var fallback = AssessFallback(ifc);
        var hostPlacement = new Placement(host.HostDocumentKey, null);
        var sourceObs = new List<SourceObservation>(1 + placements.Count) {
            new(
                hostPlacement,
                host.HostDocumentKey,
                new SourceRevision(
                    RevisionKind.Observed,
                    host.HostRevision,
                    host.HostVersion,
                    null,
                    host.HostFence,
                    new DocumentBasisRef(host.HostDocumentKey, host.HostSdkSource, host.HostFence, host.HostRevision)),
                Frame3.Identity.ToMatrix(),
                SceneSourceState.Loaded,
                host.HostOpenWorksets)
        };

        var chunkMap = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        var chunkRefs = new List<GeometryChunkRef>();
        var placedSources = new List<PlacedSourceSnapshot>(1 + placements.Count);
        var omissions = new List<Omission>();
        var coverageGaps = new List<CoverageGap>();

        // Source 0: host elements (optional focus/context elements from host document).
        var hostElements = new List<PlacedElementRef>();
        foreach (var he in host.HostElements ?? []) {
            var box = ComputeTriangleBounds(he.LocalTriangles);
            if (!BoxCoverage.IsValid(box)) continue;
            var row = new PrimRow(0, he.ElementId, he.UniqueId, he.Category, he.Kind, box, he.LocalTriangles.Length, HeightRole: he.HeightRole);
            var key = new ObservationKey(host.HostDocumentKey, he.UniqueId, he.VersionGuid, RepresentationKind.NativeMesh);
            var encoded = GetOrEncodeChunk(chunkMemo, key, he.Category, row, he.LocalTriangles, precision);
            if (!chunkMap.ContainsKey(encoded.Ref.Sha256)) {
                chunkMap[encoded.Ref.Sha256] = encoded.Bytes;
                chunkRefs.Add(encoded.Ref);
            }
            hostElements.Add(new PlacedElementRef(
                he.ElementId, he.UniqueId, encoded.Ref.Sha256,
                AcquisitionOutcome.Acquired, AcquisitionReason.None,
                box, he.Category, he.CategoryId, he.HeightRole, he.Run, he.OrientedBox));
        }
        placedSources.Add(new PlacedSourceSnapshot(
            0, SourceKind.Host, hostPlacement, host.HostDocumentKey, hostElements,
            LinkInstanceId: null, Name: host.HostName, SdkSource: host.HostSdkSource));

        // Sources 1..N: each Revit placement of the IFC link shares source-local PESG chunks.
        var fileSha = ifc.Identity.FileSha256;
        var chunkVersion = SourceVersionFor(fileSha);
        var unverifiedBasisSource = UnverifiedBasisSourcePrefix + fileSha.Substring(0, 16);
        var hasFileWideGap = HasFileWideGap(ifc);
        var fileWideGapCount = FileWideGapCount(ifc);

        var scopedPlacements = 0;
        var sharedRefs = 0;

        for (var i = 0; i < placements.Count; i++) {
            var binding = placements[i];
            var placement = new Placement(host.HostDocumentKey, binding.LinkUniqueId);
            // Bind BOTH Revit's link version AND the raw IFC file SHA-256 so changing either invalidates reuse.
            var combinedVersion = $"revit:{binding.LinkRevitVersion}|ifc:{fileSha}";
            sourceObs.Add(new SourceObservation(
                placement,
                binding.LinkDocumentKey,
                new SourceRevision(
                    RevisionKind.Observed,
                    binding.LinkChangeRevision,
                    combinedVersion,
                    null,
                    binding.LinkFence,
                    new DocumentBasisRef(binding.LinkDocumentKey, unverifiedBasisSource, binding.LinkFence, binding.LinkChangeRevision)),
                binding.ToHost.ToMatrix(),
                SceneSourceState.Loaded,
                binding.OpenWorksets));

            var invFrame = InvertRigid(binding.ToHost);
            var localScopeBoxes = new Aabb[hostScopeBoxes.Count];
            for (var b = 0; b < hostScopeBoxes.Count; b++)
                localScopeBoxes[b] = TransformBounds(invFrame, hostScopeBoxes[b]);

            var placedEls = new List<PlacedElementRef>();

            // File-wide unlocated omissions (unresolved units, malformed records, unclaimed shapes, void/projection relations).
            if (hasFileWideGap) {
                omissions.Add(new Omission(placement, null, CoverageReason.PartialGeometry, Box: null));
                coverageGaps.Add(new CoverageGap(placement, null, CoverageReason.PartialGeometry, Math.Max(1, fileWideGapCount)));
            }

            // Per-element skipped physical products (unknown extent -> withhold CLEAR on this placement).
            var seenSubjects = new HashSet<string>(StringComparer.Ordinal);
            foreach (var sk in ifc.SkippedElements) {
                var subjectId = !string.IsNullOrWhiteSpace(sk.GlobalId)
                    ? SubjectIdFor(sk.GlobalId!)
                    : $"{SubjectPrefix}step-{sk.StepId}";
                // Disambiguate duplicate GlobalIds with step id so snapshot remains structurally valid while keeping the omission.
                if (!seenSubjects.Add(subjectId))
                    subjectId = $"{subjectId}#step-{sk.StepId}";
                var reason = sk.Reason == IfcSkipReason.UnsupportedGeometry
                    ? AcquisitionReason.Unsupported
                    : AcquisitionReason.GeometryRead;
                placedEls.Add(new PlacedElementRef(
                    ElementId: 0,
                    SubjectUniqueId: subjectId,
                    ChunkSha256: null,
                    Outcome: AcquisitionOutcome.Failed,
                    Reason: reason,
                    HostBox: null,
                    Category: sk.Category));
                omissions.Add(new Omission(placement, subjectId, CoverageReason.FailedGeometry, Box: null));
                coverageGaps.Add(new CoverageGap(placement, subjectId, CoverageReason.FailedGeometry, 1));
            }

            // Scoped physical elements overlapping at least one inverse-transformed scope box.
            foreach (var el in ifc.Elements) {
                if (!OverlapsAny(el.LocalBox, localScopeBoxes)) continue;

                var subjectId = SubjectIdFor(el.GlobalId);
                if (!seenSubjects.Add(subjectId))
                    subjectId = $"{subjectId}#step-{el.StepId}";
                var hostBox = TransformBounds(binding.ToHost, el.LocalBox);

                // Element with BOTH tessellated faces and an unsupported item -> partial omission, never CLEAR.
                if (el.HasUnsupportedItems) {
                    placedEls.Add(new PlacedElementRef(
                        ElementId: 0,
                        SubjectUniqueId: subjectId,
                        ChunkSha256: null,
                        Outcome: AcquisitionOutcome.Partial,
                        Reason: AcquisitionReason.Unsupported,
                        HostBox: hostBox,
                        Category: el.Category,
                        HeightRole: el.HeightRole));
                    omissions.Add(new Omission(placement, subjectId, CoverageReason.PartialGeometry, hostBox));
                    coverageGaps.Add(new CoverageGap(placement, subjectId, CoverageReason.PartialGeometry, 1));
                    continue;
                }

                // Source-local PESG v1 chunk: NO placement in ObservationKey, so repeated/rotated placements share bytes.
                var key = new ObservationKey(binding.LinkDocumentKey, subjectId, chunkVersion, RepresentationKind.NativeMesh);
                var encoded = GetOrEncodeIfcElement(chunkMemo, key, subjectId, el, precision);
                if (!chunkMap.ContainsKey(encoded.Ref.Sha256)) {
                    chunkMap[encoded.Ref.Sha256] = encoded.Bytes;
                    chunkRefs.Add(encoded.Ref);
                } else {
                    sharedRefs++;
                }

                // Approximated faces (inner voids read outer-only or fallback fan): renderable in Scene, withheld from strict Mesh CLEAR.
                if (el.HasApproximatedFaces) {
                    omissions.Add(new Omission(placement, subjectId, CoverageReason.Approximate, hostBox));
                    coverageGaps.Add(new CoverageGap(placement, subjectId, CoverageReason.Approximate, 1));
                }

                placedEls.Add(new PlacedElementRef(
                    ElementId: 0,
                    SubjectUniqueId: subjectId,
                    ChunkSha256: encoded.Ref.Sha256,
                    Outcome: AcquisitionOutcome.Acquired,
                    Reason: AcquisitionReason.None,
                    HostBox: hostBox,
                    Category: el.Category,
                    CategoryId: null,
                    HeightRole: el.HeightRole));
                scopedPlacements++;
            }

            placedSources.Add(new PlacedSourceSnapshot(
                SourceIndex: i + 1,
                Kind: SourceKind.IfcLink,
                Placement: placement,
                DocumentKey: binding.LinkDocumentKey,
                Elements: placedEls,
                LinkInstanceId: binding.LinkInstanceId,
                Name: binding.LinkName,
                SdkSource: binding.LinkSdkSource));
        }

        var basis = new EvidenceBasis(host.HostDocumentKey, host.HostFence, host.HostRevision, sourceObs);
        var rules = new SpaceCaptureRules(
            [SourceKind.Host, SourceKind.IfcLink],
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            AcquisitionRequested: true);
        var searchedBoxes = SpaceCoverage.SearchedBoxes(hostScopeBoxes, SpaceDetail.Mesh, rules, omissions);

        var obsId = string.IsNullOrWhiteSpace(observationId)
            ? $"ifc-{fileSha.Substring(0, 16)}-{host.HostRevision}"
            : observationId!;

        var snapshot = new SpaceObservationSnapshot(
            SchemaVersion: SpaceReplayProtocol.SchemaVersion,
            ObservationId: obsId,
            ObservedAt: host.ObservedAt,
            RuleVersion: UnverifiedRuleVersion,
            Frame: SpatialEvidence.HostInternalFt,
            Basis: basis,
            SearchedBoxes: searchedBoxes,
            Coverage: coverageGaps,
            Sources: placedSources,
            Chunks: chunkRefs,
            Levels: host.Levels,
            FocusReadings: host.FocusReadings);

        long totalChunkBytes = 0;
        foreach (var b in chunkMap.Values) totalChunkBytes += b.LongLength;

        return new IfcScopedSnapshot(
            Snapshot: snapshot,
            Chunks: chunkMap,
            SourceIdentity: ifc.Identity,
            Fallback: fallback,
            ScopedElementPlacements: scopedPlacements,
            DistinctChunksEncoded: chunkRefs.Count,
            SharedChunkReferences: sharedRefs,
            ChunkBytesTotal: totalChunkBytes,
            EncodeMs: clock.Elapsed.TotalMilliseconds);
    }

    /// <summary>Exact inverse of a rigid <see cref="Frame3" /> (valid for both proper rotations and reflections).</summary>
    public static Frame3 InvertRigid(Frame3 frame) {
        if (!frame.IsRigid) throw new ArgumentException("Frame must be rigid to invert orthogonally.", nameof(frame));
        if (frame.IsIdentity) return Frame3.Identity;
        // Orthogonal inverse: R^-1 = R^T, Origin^-1 = -R^T * Origin.
        var invX = new Vec3(frame.X.X, frame.Y.X, frame.Z.X);
        var invY = new Vec3(frame.X.Y, frame.Y.Y, frame.Z.Y);
        var invZ = new Vec3(frame.X.Z, frame.Y.Z, frame.Z.Z);
        var invOrigin = new Vec3(
            -frame.X.Dot(frame.Origin),
            -frame.Y.Dot(frame.Origin),
            -frame.Z.Dot(frame.Origin));
        return new Frame3(invOrigin, invX, invY, invZ);
    }

    internal static Aabb TransformBounds(Frame3 frame, Aabb box) =>
        frame.Bounds(new Vec3(box.MinX, box.MinY, box.MinZ), new Vec3(box.MaxX, box.MaxY, box.MaxZ));

    private static bool OverlapsAny(Aabb box, Aabb[] regions) {
        for (var i = 0; i < regions.Length; i++) {
            if (box.Overlaps(regions[i])) return true;
        }
        return false;
    }

    private static bool HasFileWideGap(IfcReadResult ifc) =>
        !ifc.Identity.LengthUnitResolved
        || ifc.MalformedRecords > 0
        || ifc.UnclaimedShapeCount > 0
        || ifc.DuplicateGlobalIdCount > 0
        || ifc.UnsupportedGeometryCounts.ContainsKey("IFCRELVOIDSELEMENT")
        || ifc.UnsupportedGeometryCounts.ContainsKey("IFCRELPROJECTSELEMENT")
        || (ifc.UnsupportedGeometryTotal > 0 && ifc.SkippedElements.Length == 0 && !ifc.Elements.Any(e => e.HasUnsupportedItems));

    private static int FileWideGapCount(IfcReadResult ifc) {
        long count = 0;
        if (!ifc.Identity.LengthUnitResolved) count++;
        count += ifc.MalformedRecords + ifc.UnclaimedShapeCount + ifc.DuplicateGlobalIdCount;
        if (ifc.UnsupportedGeometryCounts.TryGetValue("IFCRELVOIDSELEMENT", out var voids)) count += voids;
        if (ifc.UnsupportedGeometryCounts.TryGetValue("IFCRELPROJECTSELEMENT", out var projs)) count += projs;
        if (count == 0 && ifc.UnsupportedGeometryTotal > 0) count = ifc.UnsupportedGeometryTotal;
        return (int)Math.Min(int.MaxValue, count);
    }

    private static EncodedGeometryChunk GetOrEncodeIfcElement(
        IDictionary<ObservationKey, EncodedGeometryChunk>? memo,
        ObservationKey key,
        string subjectId,
        IfcElement el,
        GeometryCoordinatePrecision precision
    ) {
        if (memo is not null && memo.TryGetValue(key, out var cached)) return cached;
        var triCount = el.TriangleCount;
        var tris = new Triangle3[triCount];
        var verts = el.LocalVertices;
        for (var t = 0; t < triCount; t++) {
            var v = t * 3;
            tris[t] = Triangle3.FromPacked(verts[v], verts[v + 1], verts[v + 2], 0);
        }
        // ElementId is explicitly 0 (never leaking IFC #StepId as a Revit ElementId).
        // PrimKind is explicitly Mesh (never falsely claiming a verified closed Revit Solid).
        var row = new PrimRow(0, 0, subjectId, el.Category, PrimKind.Mesh, el.LocalBox, triCount, HeightRole: el.HeightRole);
        var encoded = SpaceGeometryChunkCodec.Encode(key, el.Category, [row], tris, precision);
        if (memo is not null) memo[key] = encoded;
        return encoded;
    }

    private static EncodedGeometryChunk GetOrEncodeChunk(
        IDictionary<ObservationKey, EncodedGeometryChunk>? memo,
        ObservationKey key,
        string category,
        PrimRow row,
        Triangle3[] triangles,
        GeometryCoordinatePrecision precision
    ) {
        if (memo is not null && memo.TryGetValue(key, out var cached)) return cached;
        var encoded = SpaceGeometryChunkCodec.Encode(key, category, [row], triangles, precision);
        if (memo is not null) memo[key] = encoded;
        return encoded;
    }

    private static Aabb ComputeTriangleBounds(Triangle3[] triangles) {
        var box = Aabb.Empty;
        foreach (var t in triangles) box = box.Include(t.A).Include(t.B).Include(t.C);
        return box;
    }
}
