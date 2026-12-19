using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;

namespace Pe.Space.Ifc;

/// <summary>One element extracted by the separate out-of-process <c>IfcOpenShell</c> helper.</summary>
public sealed record IfcHelperElement(
    string GlobalId,
    string IfcClass,
    string Category,
    HeightRole HeightRole,
    Aabb LocalBox,
    int TriangleCount,
    string ChunkSha256,
    long ChunkBytes
);

/// <summary>One physical product that the separate <c>IfcOpenShell</c> helper failed, timed out on, or rejected as duplicate.</summary>
public sealed record IfcHelperFailedElement(
    string GlobalId,
    string IfcClass,
    string Category,
    string Reason
);

/// <summary>Verified output from the separate out-of-process <c>IfcOpenShell</c> helper (<c>pe_ifc_helper.py</c>).</summary>
public sealed record IfcHelperOutput(
    string HelperVersion,
    string IfcOpenShellVersion,
    string FileSha256,
    long FileBytes,
    string Schema,
    bool TimedOut,
    double OpenMs,
    double GeomMs,
    long VmRssBytes,
    int ExpectedPhysicalElements,
    int AcquiredElements,
    int EmittedElements,
    IReadOnlyList<string> DuplicateGlobalIds,
    IReadOnlyList<IfcHelperElement> Elements,
    IReadOnlyList<IfcHelperFailedElement> FailedElements,
    IReadOnlyDictionary<string, byte[]> Chunks,
    int UnidentifiedProductCount = 0,
    int IteratorErrorCount = 0,
    int MalformedRowCount = 0,
    int MissingChunkCount = 0,
    double MesherLinearDeflectionFt = 0.0
);

/// <summary>Outcome of invoking the separate out-of-process <c>IfcOpenShell</c> helper.</summary>
public sealed record IfcHelperResult(
    bool Succeeded,
    string? FallbackReason,
    string? Diagnostic,
    IfcHelperOutput? Output,
    double ElapsedMs
);

/// <summary>
///     Single-world direct-IFC reconciler executed behind <c>Pe.Space.Runner</c> (outside Revit).
///     - Never creates a synthetic source world, never invents subjects, placements, or rule versions.
///     - Reconciles Revit's own native attested <see cref="SpaceObservationSnapshot" /> and private ephemeral
///       <see cref="IfcDirectStagingManifest" /> by unique <c>IFC_GUID</c> join and verified IFC-to-link frame.
///     - Hashes the exact immutable byte buffer parsed by both C# <see cref="IfcFastReader" /> and the packaged
///       <c>IfcOpenShell</c> helper (zero TOCTOU between hash and parse).
///     - Marks every direct-substituted element with <see cref="RepresentationKind.IfcDirectMesh" />,
///       <see cref="AcquisitionOutcome.Approximate" />, and a disclosed <see cref="CoverageReason.Approximate" /> omission
///       so pictures render truthfully while strict clearance/routing/write queries always require native Revit geometry.
///     - Emits ZERO file paths in any receipt, snapshot, chunk, reason, or diagnostic.
/// </summary>
public static class IfcDirectReconciler {
    /// <summary>Memory-safety file size cap for invoking the separate IfcOpenShell helper (256 MiB).</summary>
    public const long DefaultHelperMaxFileBytes = 256L * 1024 * 1024;
    public const double MinDeadlineSeconds = 1.0;
    public const double MaxDeadlineSeconds = 25.0;
    public const int MaxThreads = 6;
    public const string SourceVersionPrefix = "ifc-sha256:";

    /// <summary>IEEE-754 binary32 machine epsilon (<c>2^-23</c>), matching <c>Vector3</c> and <c>PESG</c> v1 float32 vertices.</summary>
    public const double Float32UnitRoundoff = 1.0 / (1 << 23);
    /// <summary>Hard safety ceiling on declared OpenCASCADE helper mesher linear deflection (5 mm in feet).</summary>
    public const double MaxDeclaredMesherDeflectionFt = 0.005 / 0.3048;

    /// <summary>
    ///     Exact IEEE-754 binary32 1-ULP spacing at <paramref name="coord" />, computed independently per axis
    ///     so a large X coordinate never inflates Y or Z precision.
    /// </summary>
    public static unsafe double Float32AxisUlpFt(double coord) {
        if (double.IsNaN(coord) || double.IsInfinity(coord)) return double.PositiveInfinity;
        var absF = (float)Math.Abs(coord);
        if (float.IsInfinity(absF)) return double.PositiveInfinity;
        var bits = *(uint*)&absF;
        var nextBits = bits + 1u;
        var next = *(float*)&nextBits;
        return (double)next - (double)absF;
    }

    /// <summary>
    ///     Representation-derived per-axis numerical precision bound (in feet) for comparing an external IFC
    ///     element's transformed float32 bounds on ONE axis against Revit's attested link-local bounds on that
    ///     same axis: 2 float32 ULPs at that axis's own coordinate magnitude (covering float32 vertex packing
    ///     plus unit/rigid-frame rounding on that axis, with a sub-micron 2^-23 ft floor for coordinates at 0)
    ///     plus the explicitly configured OpenCASCADE chordal deflection (0 for C# exact polygonal reads).
    /// </summary>
    public static double AxisBoundPrecisionFt(double minCoord, double maxCoord, double mesherLinearDeflectionFt = 0.0) {
        var axisMag = Math.Max(Math.Abs(minCoord), Math.Abs(maxCoord));
        var ulp = Math.Max(Float32AxisUlpFt(axisMag), Float32UnitRoundoff);
        return (2.0 * ulp) + Math.Max(0.0, mesherLinearDeflectionFt);
    }

    /// <summary>
    ///     Scans a complete native link document element inventory and returns every non-empty trimmed
    ///     <c>IFC_GUID</c> shared by two or more distinct Revit <c>ElementId</c>s. Callers exclude ALL
    ///     elements with an ambiguous <c>IFC_GUID</c> (including the first occurrence) before any deferral.
    /// </summary>
    public static HashSet<string> FindAmbiguousNativeIfcGuids(IEnumerable<(long ElementId, string? IfcGuid)> inventory) {
        var ownerByGuid = new Dictionary<string, long>(StringComparer.Ordinal);
        var ambiguous = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (elementId, rawGuid) in inventory) {
            if (string.IsNullOrWhiteSpace(rawGuid)) continue;
            var guid = rawGuid!.Trim();
            if (ownerByGuid.TryGetValue(guid, out var firstId)) {
                if (firstId != elementId) ambiguous.Add(guid);
            } else {
                ownerByGuid[guid] = elementId;
            }
        }
        return ambiguous;
    }

    /// <summary>Parses a lossless positive canonical decimal int64 UTC ticks string (refuses zero, negative, or non-decimal).</summary>
    public static bool TryParsePositiveTicks(string? raw, out long ticks) {
        ticks = 0;
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var s = raw!.Trim();
        if (s.Length == 0 || s[0] == '0') return false;
        for (var i = 0; i < s.Length; i++) {
            if (s[i] is < '0' or > '9') return false;
        }
        return long.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out ticks) && ticks > 0;
    }

    public static bool IsValidStagingToken(string? token) {
        if (token is not { Length: 32 }) return false;
        for (var i = 0; i < 32; i++) {
            var c = token[i];
            if (!((c is >= '0' and <= '9') || (c is >= 'a' and <= 'f'))) return false;
        }
        return true;
    }

    public static string SourceVersionFor(string fileSha256) => SourceVersionPrefix + fileSha256.ToLowerInvariant();

    /// <summary>Inverts a rigid 3D frame (orthogonal rotation/reflection + translation).</summary>
    public static Frame3 InvertRigid(Frame3 f) {
        var ix = new Vec3(f.X.X, f.Y.X, f.Z.X);
        var iy = new Vec3(f.X.Y, f.Y.Y, f.Z.Y);
        var iz = new Vec3(f.X.Z, f.Y.Z, f.Z.Z);
        var io = new Vec3(-f.Origin.Dot(f.X), -f.Origin.Dot(f.Y), -f.Origin.Dot(f.Z));
        return new Frame3(io, ix, iy, iz);
    }

    /// <summary>Transforms an axis-aligned bounding box conservatively through a rigid 3D frame.</summary>
    public static Aabb TransformBounds(Frame3 f, Aabb b) {
        var r = Aabb.Empty;
        for (var i = 0; i < 8; i++) {
            var p = new Vec3(
                (i & 1) == 0 ? b.MinX : b.MaxX,
                (i & 2) == 0 ? b.MinY : b.MaxY,
                (i & 4) == 0 ? b.MinZ : b.MaxZ);
            r = r.Include(f.Point(p));
        }
        return r;
    }

    /// <summary>
    ///     Positive native write-eligibility check over a persisted snapshot. Returns <see langword="false" /> for
    ///     any snapshot containing direct-IFC chunks (<see cref="RepresentationKind.IfcDirectMesh" /> or
    ///     <c>ifc-sha256:</c>), any non-native rule version, or any partial/missing/unverified provenance.
    ///     Native Revit reads remain sole geometry authority for write eligibility.
    /// </summary>
    public static bool IsNativeWriteEligible(SpaceObservationSnapshot? snapshot) {
        if (snapshot is null) return false;
        if (!string.Equals(snapshot.RuleVersion, SpaceReplayProtocol.DefaultRuleVersion, StringComparison.Ordinal))
            return false;
        if (SpaceReplay.SnapshotDefect(snapshot) is not null)
            return false;
        var basis = snapshot.Basis;
        if (!SourceObservations.HasBasis(basis.Sources, basis.HostDocumentKey, basis.Revision, basis.Fence))
            return false;
        if (basis.Sources.Any(s => s.Availability != SceneSourceState.Loaded || SceneCompleteness.HasDirectIfcSourceMarker(s)))
            return false;
        if (HasDirectIfcChunks(snapshot))
            return false;
        if (snapshot.Sources.Any(s => s.Elements.Any(e =>
            e.SubjectUniqueId.StartsWith(SceneCompleteness.DirectIfcSubjectPrefix, StringComparison.OrdinalIgnoreCase))))
            return false;
        return true;
    }

    public static bool HasDirectIfcChunks(SpaceObservationSnapshot snapshot) =>
        snapshot.Chunks.Any(c =>
            c.Key.Representation == RepresentationKind.IfcDirectMesh
            || c.Key.VersionGuid.StartsWith(SourceVersionPrefix, StringComparison.OrdinalIgnoreCase)
            || c.Key.UniqueId.StartsWith(SceneCompleteness.DirectIfcSubjectPrefix, StringComparison.OrdinalIgnoreCase));

    private sealed record ExtractedGeometry(
        string GlobalId,
        Aabb LocalBox,
        Triangle3[] Triangles
    );

    private sealed record FileExtractionResult(
        bool Succeeded,
        IfcIngestRoute Route,
        string? FileSha256,
        long FileBytes,
        string? Schema,
        string? HelperVersion,
        string? FallbackReason,
        string? ReasonDetail,
        IReadOnlyDictionary<string, ExtractedGeometry>? ElementsByGuid,
        double ParseMs,
        double HelperMs,
        long HelperRssBytes,
        double MesherLinearDeflectionFt = 0.0
    );

    /// <summary>
    ///     Reconciles every pending IFC link element in <paramref name="request" /> against the exact
    ///     Revit-attested <paramref name="nativeSnapshot" /> and <paramref name="nativeChunks" />.
    ///     A single deadline covers Runner parsing, helper invocation, verification, and staging.
    /// </summary>
    public static SpaceReplayResponse Execute(
        SpaceObservationSnapshot nativeSnapshot,
        IReadOnlyDictionary<string, byte[]> nativeChunks,
        ReconcileIfcDirectRequest request,
        Func<byte[], string, IReadOnlyList<Aabb>, int, double, CancellationToken, IfcHelperResult>? invokeHelper,
        Func<SpaceObservationSnapshot, IReadOnlyDictionary<string, byte[]>, SpaceStagingReceipt>? stageSnapshot,
        long helperMaxFileBytes = DefaultHelperMaxFileBytes,
        CancellationToken cancellation = default
    ) {
        var clock = Stopwatch.StartNew();
        if (nativeSnapshot is null) throw new ArgumentNullException(nameof(nativeSnapshot));
        if (request is null) throw new ArgumentNullException(nameof(request));
        cancellation.ThrowIfCancellationRequested();

        var provenance = SpaceReplay.BuildProvenance(nativeSnapshot);
        var rawDeadline = !double.IsNaN(request.DeadlineSeconds) && !double.IsInfinity(request.DeadlineSeconds)
            ? request.DeadlineSeconds
            : 20.0;
        var deadlineSeconds = Math.Max(MinDeadlineSeconds, Math.Min(MaxDeadlineSeconds, rawDeadline));
        var threads = Math.Max(1, Math.Min(MaxThreads, request.Threads));
        double RemainingSeconds() => deadlineSeconds - clock.Elapsed.TotalSeconds;

        var validationError = ValidateInputs(
            nativeSnapshot, request.PrivateManifest, request.OutputStagingToken,
            out var sourceMap, out var framesByPlacement, out var ifcToLinkByPlacement, out var ticksByPlacement);
        if (validationError is { } err) {
            return NativeFallbackResponse(provenance, clock, err.Code, [err.Message], []);
        }

        // Preserve all existing native chunks and verify none are missing before modifying anything.
        var mergedChunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        foreach (var kv in nativeChunks)
            mergedChunks[kv.Key.ToLowerInvariant()] = kv.Value;

        var manifest = request.PrivateManifest;
        // Group bindings by private file path so repeated placements parse and hash the immutable input ONCE.
        var bindingsByPath = new Dictionary<string, List<IfcDirectSourceBinding>>(StringComparer.Ordinal);
        foreach (var src in manifest.Sources) {
            if (!bindingsByPath.TryGetValue(src.PrivateIfcPath, out var list)) {
                list = [];
                bindingsByPath[src.PrivateIfcPath] = list;
            }
            list.Add(src);
        }

        var extractionByPath = new Dictionary<string, FileExtractionResult>(StringComparer.Ordinal);
        var expectedFileMetaByPath = new Dictionary<string, (long Length, long Ticks)>(StringComparer.Ordinal);
        foreach (var kv in bindingsByPath) {
            cancellation.ThrowIfCancellationRequested();
            if (RemainingSeconds() <= 0) {
                return NativeFallbackResponse(provenance, clock, "ifc-deadline-exceeded",
                    ["Direct-IFC reconciliation exceeded its single deadline; falling back to native Revit."], []);
            }
            var path = kv.Key;
            var group = kv.Value;
            var requestedGuids = new HashSet<string>(
                group.SelectMany(b => b.Elements.Select(e => e.IfcGlobalId)),
                StringComparer.Ordinal);
            var localScopeBoxes = ComputeUnionIfcBoxes(group, ifcToLinkByPlacement);
            var expectedLen = group[0].FileLength;
            var expectedTicks = ticksByPlacement[group[0].Placement];
            if (group.Any(b => b.FileLength != expectedLen || ticksByPlacement[b.Placement] != expectedTicks)) {
                return NativeFallbackResponse(provenance, clock, "ifc-file-metadata-inconsistent",
                    ["Repeated placements of the same IFC source reported inconsistent file metadata; falling back to native Revit."], []);
            }
            expectedFileMetaByPath[path] = (expectedLen, expectedTicks);

            var extracted = ExtractImmutableFile(
                path, expectedLen, expectedTicks, requestedGuids, localScopeBoxes,
                request.Mode, threads, RemainingSeconds, invokeHelper, helperMaxFileBytes, cancellation);
            extractionByPath[path] = extracted;
        }

        // Reconcile EVERY source and EVERY requested element against the native inventory.
        var encodeClock = Stopwatch.StartNew();
        var receipts = new List<ReconcileIfcSourceReceipt>(manifest.Sources.Count);
        var chunkMemo = new Dictionary<ObservationKey, EncodedGeometryChunk>();
        var chunkRefsBySha = new Dictionary<string, GeometryChunkRef>(StringComparer.OrdinalIgnoreCase);
        foreach (var existingRef in nativeSnapshot.Chunks)
            chunkRefsBySha[existingRef.Sha256.ToLowerInvariant()] = existingRef;

        var elementUpdates = new Dictionary<(Placement Placement, string SubjectUniqueId), PlacedElementRef>();
        var directOmissions = new List<(Placement Placement, string SubjectUniqueId, Aabb HostBox)>();
        var anyHelper = false;
        string? firstFailureReason = null;
        var failureReasons = new List<string>();

        foreach (var binding in manifest.Sources) {
            cancellation.ThrowIfCancellationRequested();
            if (RemainingSeconds() <= 0) {
                return NativeFallbackResponse(provenance, clock, "ifc-deadline-exceeded",
                    ["Direct-IFC reconciliation exceeded its single deadline; falling back to native Revit."], receipts);
            }

            var fileExt = extractionByPath[binding.PrivateIfcPath];
            if (!fileExt.Succeeded || fileExt.ElementsByGuid is null || fileExt.FileSha256 is null) {
                firstFailureReason ??= fileExt.FallbackReason ?? "ifc-extraction-failed";
                failureReasons.Add(fileExt.ReasonDetail ?? $"Direct-IFC extraction failed ({firstFailureReason}); falling back to native Revit.");
                receipts.Add(new ReconcileIfcSourceReceipt(
                    binding.Placement, binding.LinkDocumentKey, IfcIngestRoute.NativeFallback,
                    fileExt.FileSha256, fileExt.FileBytes, fileExt.Schema, fileExt.HelperVersion,
                    binding.Elements.Count, 0, binding.Elements.Count,
                    fileExt.FallbackReason ?? "ifc-extraction-failed",
                    fileExt.ParseMs, fileExt.HelperMs, 0, fileExt.HelperRssBytes));
                continue;
            }

            if (fileExt.Route == IfcIngestRoute.IfcOpenShellHelper) anyHelper = true;
            var swSourceEncode = Stopwatch.StartNew();

            // 1. Reconcile every requested element by exact unique GlobalId join.
            var matched = new List<(IfcDirectPendingElement Pending, ExtractedGeometry Geom)>(binding.Elements.Count);
            var missingCount = 0;
            foreach (var pending in binding.Elements) {
                if (fileExt.ElementsByGuid.TryGetValue(pending.IfcGlobalId, out var geom) && geom.Triangles.Length > 0)
                    matched.Add((pending, geom));
                else
                    missingCount++;
            }
            if (missingCount > 0) {
                var reasonCode = "ifc-elements-missing";
                firstFailureReason ??= reasonCode;
                failureReasons.Add($"{missingCount} of {binding.Elements.Count} native IFC link element(s) had no unique exact match in the external IFC file; falling back to native Revit.");
                receipts.Add(new ReconcileIfcSourceReceipt(
                    binding.Placement, binding.LinkDocumentKey, IfcIngestRoute.NativeFallback,
                    fileExt.FileSha256, fileExt.FileBytes, fileExt.Schema, fileExt.HelperVersion,
                    binding.Elements.Count, matched.Count, missingCount, reasonCode,
                    fileExt.ParseMs, fileExt.HelperMs, 0, fileExt.HelperRssBytes));
                continue;
            }

            // 2. Apply Revit's independently attested authoritative IFC-to-link rigid transform (never guessed or
            //    fitted from bounds) and verify every matched element independently per axis against representation precision.
            var ifcToLink = ifcToLinkByPlacement[binding.Placement];
            var transformedMatched = new List<(IfcDirectPendingElement Pending, Aabb LinkLocalBox, Triangle3[] LinkLocalTriangles)>(matched.Count);
            foreach (var (pending, geom) in matched) {
                var (linkTris, linkBox) = ApplyRigidFrame(ifcToLink, geom.Triangles);
                transformedMatched.Add((pending, linkBox, linkTris));
            }
            if (!TryVerifyAuthoritativeFrame(transformedMatched, fileExt.MesherLinearDeflectionFt, out var frameError)) {
                var reasonCode = "ifc-frame-mismatch";
                firstFailureReason ??= reasonCode;
                failureReasons.Add(frameError ?? "External IFC geometry under the authoritative IFC-to-link transform did not match native Revit link bounds; falling back to native Revit.");
                receipts.Add(new ReconcileIfcSourceReceipt(
                    binding.Placement, binding.LinkDocumentKey, IfcIngestRoute.NativeFallback,
                    fileExt.FileSha256, fileExt.FileBytes, fileExt.Schema, fileExt.HelperVersion,
                    binding.Elements.Count, 0, binding.Elements.Count, reasonCode,
                    fileExt.ParseMs, fileExt.HelperMs, 0, fileExt.HelperRssBytes));
                continue;
            }

            // 3. Encode source-local PESG v1 chunks preserving Revit's real ElementId, UniqueId, Category, HeightRole.
            var versionGuid = SourceVersionFor(fileExt.FileSha256);

            foreach (var (pending, linkLocalBox, linkLocalTris) in transformedMatched) {
                var key = new ObservationKey(
                    binding.LinkDocumentKey,
                    pending.SubjectUniqueId,
                    versionGuid,
                    RepresentationKind.IfcDirectMesh);

                if (!chunkMemo.TryGetValue(key, out var encoded)) {
                    var cat = string.IsNullOrWhiteSpace(pending.Category) ? "Generic Models" : pending.Category!;
                    var hr = pending.HeightRole ?? HeightRole.None;
                    var row = new PrimRow(0, pending.ElementId, pending.SubjectUniqueId, cat, PrimKind.Mesh, linkLocalBox, linkLocalTris.Length, HeightRole: hr);
                    encoded = SpaceGeometryChunkCodec.Encode(key, cat, [row], linkLocalTris, GeometryCoordinatePrecision.Float32);
                    chunkMemo[key] = encoded;
                }

                var sha = encoded.Ref.Sha256.ToLowerInvariant();
                if (!mergedChunks.ContainsKey(sha)) mergedChunks[sha] = encoded.Bytes;
                if (!chunkRefsBySha.ContainsKey(sha)) chunkRefsBySha[sha] = encoded.Ref;

                elementUpdates[(binding.Placement, pending.SubjectUniqueId)] = new PlacedElementRef(
                    ElementId: pending.ElementId,
                    SubjectUniqueId: pending.SubjectUniqueId,
                    ChunkSha256: encoded.Ref.Sha256,
                    Outcome: AcquisitionOutcome.Approximate,
                    Reason: AcquisitionReason.None,
                    HostBox: pending.HostBounds,
                    Category: pending.Category,
                    CategoryId: pending.CategoryId,
                    HeightRole: pending.HeightRole);

                directOmissions.Add((binding.Placement, pending.SubjectUniqueId, pending.HostBounds));
            }

            swSourceEncode.Stop();
            receipts.Add(new ReconcileIfcSourceReceipt(
                binding.Placement, binding.LinkDocumentKey, fileExt.Route,
                fileExt.FileSha256, fileExt.FileBytes, fileExt.Schema, fileExt.HelperVersion,
                binding.Elements.Count, matched.Count, 0, null,
                fileExt.ParseMs, fileExt.HelperMs, swSourceEncode.Elapsed.TotalMilliseconds, fileExt.HelperRssBytes));
        }

        if (firstFailureReason is not null) {
            return NativeFallbackResponse(provenance, clock, firstFailureReason, failureReasons, receipts);
        }

        // Update the native snapshot in place: exact same Basis, RuleVersion, FocusReadings, Levels, native elements & omissions,
        // plus reconciled direct-IFC chunks and disclosed Approximate omissions on overlapping searches.
        var updatedSources = new List<PlacedSourceSnapshot>(nativeSnapshot.Sources.Count);
        foreach (var src in nativeSnapshot.Sources) {
            var updatedEls = new List<PlacedElementRef>(src.Elements.Count);
            foreach (var el in src.Elements) {
                if (elementUpdates.TryGetValue((src.Placement, el.SubjectUniqueId), out var replaced))
                    updatedEls.Add(replaced);
                else
                    updatedEls.Add(el);
            }
            updatedSources.Add(src with { Elements = updatedEls });
        }

        var reconciledPlacements = new HashSet<Placement>(directOmissions.Select(d => d.Placement));
        var updatedSearches = new List<SpaceSearch>(nativeSnapshot.Searches.Count);
        foreach (var search in nativeSnapshot.Searches) {
            var oms = new List<Omission>(search.Omissions);
            var existingApprox = new HashSet<(Placement, string?)>(
                oms.Where(o => o.Reason == CoverageReason.Approximate).Select(o => (o.Placement, o.SubjectUniqueId)));
            // Placement-level Approximate omission on the direct-IFC search ensures ANY strict query
            // (Sweep/Containment/Corridor/Route/Slice/Probe/Census) overlapping this search refuses
            // to certify CLEAR over direct-IFC geometry and requests a native recapture, while Scene
            // (AllowDisclosedOmissions: true) renders truthfully and a subsequent clean native search
            // satisfies SpaceCoverage.Cover cleanly when composed.
            foreach (var pl in reconciledPlacements) {
                if (existingApprox.Add((pl, null)))
                    oms.Add(new Omission(pl, null, CoverageReason.Approximate));
            }
            foreach (var (pl, uid, hostBox) in directOmissions) {
                if (search.Boxes.Any(b => b.Overlaps(hostBox)) && existingApprox.Add((pl, uid)))
                    oms.Add(new Omission(pl, uid, CoverageReason.Approximate, hostBox));
            }
            updatedSearches.Add(search with { Omissions = oms });
        }

        var updatedCoverage = new List<CoverageGap>(nativeSnapshot.Coverage);
        var existingCoverage = new HashSet<(Placement, string?, CoverageReason)>(
            updatedCoverage.Select(g => (g.Placement, g.SubjectUniqueId, g.Reason)));
        foreach (var (pl, uid, hostBox) in directOmissions) {
            if (existingCoverage.Add((pl, uid, CoverageReason.Approximate)))
                updatedCoverage.Add(new CoverageGap(pl, uid, CoverageReason.Approximate, 1, hostBox));
        }

        var reconciledSnapshot = nativeSnapshot with {
            Searches = updatedSearches,
            Coverage = updatedCoverage,
            Sources = updatedSources,
            Chunks = chunkRefsBySha.Values.ToArray()
        };

        if (SpaceReplay.SnapshotDefect(reconciledSnapshot) is { } defect) {
            return NativeFallbackResponse(provenance, clock, "ifc-reconciled-snapshot-invalid",
                [$"Reconciled snapshot failed structural validation: {defect}"], receipts);
        }

        // Re-verify external file bytes (length, exact UTC ticks, AND streaming SHA-256) right before staging
        // so even a same-length, mtime-preserving replacement during extraction fails closed without staging.
        foreach (var kv in expectedFileMetaByPath) {
            cancellation.ThrowIfCancellationRequested();
            var ext = extractionByPath[kv.Key];
            if (ext.FileSha256 is null || !VerifyExternalFileUnchanged(kv.Key, kv.Value.Length, kv.Value.Ticks, ext.FileSha256)) {
                return NativeFallbackResponse(provenance, clock, "ifc-file-changed",
                    ["External IFC source file changed during direct-IFC reconciliation; discarded without staging."], receipts);
            }
        }

        cancellation.ThrowIfCancellationRequested();
        var staging = stageSnapshot is null ? null : stageSnapshot(reconciledSnapshot, mergedChunks);
        var overallRoute = anyHelper ? IfcIngestRoute.IfcOpenShellHelper : IfcIngestRoute.CSharpFast;
        var answer = new ReconcileIfcDirectAnswer(
            Status: ReconcileIfcDirectStatus.Reconciled,
            Route: overallRoute,
            CanAuthorizeNativeClearanceOrWrite: false,
            FallbackReason: null,
            Reasons: ["Reconciled Revit-attested IFC link elements as approximate direct-IFC picture geometry; native Revit remains sole authority for strict clearance and writes."],
            Sources: receipts,
            Staging: staging);

        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            ReplayMs: clock.Elapsed.TotalMilliseconds,
            ReconcileIfcDirect: answer);
    }

    private static FileExtractionResult ExtractImmutableFile(
        string privatePath,
        long expectedLength,
        long expectedLastWriteTicks,
        HashSet<string> requestedGuids,
        IReadOnlyList<Aabb> localScopeBoxes,
        IfcIngestMode mode,
        int threads,
        Func<double> remainingSeconds,
        Func<byte[], string, IReadOnlyList<Aabb>, int, double, CancellationToken, IfcHelperResult>? invokeHelper,
        long helperMaxFileBytes,
        CancellationToken cancellation
    ) {
        if (string.IsNullOrWhiteSpace(privatePath) || !Path.IsPathRooted(privatePath) || !File.Exists(privatePath)) {
            return FailedExtraction(null, 0, null, "ifc-file-unresolvable",
                "External IFC source file is missing or not a valid local path; falling back to native Revit.");
        }

        FileInfo info;
        try {
            info = new FileInfo(privatePath);
        } catch {
            return FailedExtraction(null, 0, null, "ifc-file-unreadable",
                "External IFC source file metadata could not be read; falling back to native Revit.");
        }

        if (expectedLength <= 0 || expectedLastWriteTicks <= 0) {
            return FailedExtraction(null, info.Length, null, "ifc-manifest-invalid",
                "Direct-IFC source binding lacked positive file length or UTC ticks; falling back to native Revit.");
        }

        if (info.Length != expectedLength || info.LastWriteTimeUtc.Ticks != expectedLastWriteTicks) {
            return FailedExtraction(null, info.Length, null, "ifc-file-changed",
                "External IFC source file changed since Revit attested the capture; falling back to native Revit.");
        }

        if (info.Length > int.MaxValue - 56) {
            return FailedExtraction(null, info.Length, null, "ifc-size-exceeds-cap",
                "External IFC source file exceeds maximum in-memory parse size; falling back to native Revit.");
        }

        // Single immutable read into memory: both C# parser and Python helper consume THIS exact byte buffer.
        byte[] rawBytes;
        string fileSha;
        FileInfo postReadInfo;
        try {
            rawBytes = File.ReadAllBytes(privatePath);
            fileSha = SpaceGeometryChunkCodec.ComputeSha256Hex(rawBytes);
            postReadInfo = new FileInfo(privatePath);
        } catch {
            return FailedExtraction(null, info.Length, null, "ifc-file-unreadable",
                "External IFC source file could not be read; falling back to native Revit.");
        }

        if (rawBytes.LongLength != expectedLength
            || postReadInfo.Length != expectedLength
            || postReadInfo.LastWriteTimeUtc.Ticks != expectedLastWriteTicks) {
            return FailedExtraction(fileSha, rawBytes.LongLength, null, "ifc-file-changed",
                "External IFC source file changed during read; falling back to native Revit.");
        }

        cancellation.ThrowIfCancellationRequested();

        // Tier 1: C# IfcFastReader over the exact hashed byte buffer.
        double parseMs = 0;
        string? schema = null;
        if (mode != IfcIngestMode.HelperOnly) {
            var sw = Stopwatch.StartNew();
            try {
                var parsed = IfcFastReader.Parse(rawBytes, threads, cancellation);
                parseMs = sw.Elapsed.TotalMilliseconds;
                schema = parsed.Identity.Schema;

                if (parsed.DuplicateGlobalIdCount > 0
                    && parsed.SkippedElements.Any(s => s.Reason == IfcSkipReason.DuplicateGlobalId
                        && s.GlobalId is not null && requestedGuids.Contains(s.GlobalId))) {
                    return FailedExtraction(fileSha, rawBytes.LongLength, schema, "ifc-duplicate-guid",
                        "Requested IFC GlobalId appeared on multiple physical products in the external IFC file; falling back to native Revit.",
                        parseMs);
                }

                if (parsed.Identity.LengthUnitResolved
                    && parsed.MalformedRecords == 0
                    && parsed.DuplicateGlobalIdCount == 0
                    && parsed.CoverageComplete
                    && parsed.GeometryExact) {
                    var map = new Dictionary<string, ExtractedGeometry>(StringComparer.Ordinal);
                    foreach (var el in parsed.Elements) {
                        if (!requestedGuids.Contains(el.GlobalId)) continue;
                        if (el.HasUnsupportedItems || el.HasApproximatedFaces || el.TriangleCount == 0) continue;
                        var tris = new Triangle3[el.TriangleCount];
                        for (var t = 0; t < el.TriangleCount; t++) {
                            var a = el.LocalVertices[(t * 3) + 0];
                            var b = el.LocalVertices[(t * 3) + 1];
                            var c = el.LocalVertices[(t * 3) + 2];
                            tris[t] = new Triangle3(
                                new Vec3(a.X, a.Y, a.Z),
                                new Vec3(b.X, b.Y, b.Z),
                                new Vec3(c.X, c.Y, c.Z));
                        }
                        map[el.GlobalId] = new ExtractedGeometry(el.GlobalId, el.LocalBox, tris);
                    }
                    if (requestedGuids.All(map.ContainsKey)) {
                        return new FileExtractionResult(
                            true, IfcIngestRoute.CSharpFast, fileSha, rawBytes.LongLength, schema, null,
                            null, null, map, parseMs, 0, 0);
                    }
                    return FailedExtraction(fileSha, rawBytes.LongLength, schema, "ifc-elements-missing",
                        "External IFC was parsed completely but lacked one or more Revit-requested IFC_GUID elements; falling back to native Revit.",
                        parseMs);
                }
            } catch (OperationCanceledException) {
                throw;
            } catch {
                parseMs = sw.Elapsed.TotalMilliseconds;
                if (mode == IfcIngestMode.FastOnly) {
                    return FailedExtraction(fileSha, rawBytes.LongLength, schema, "ifc-parse-failed",
                        "C# IFC fast parser failed on external IFC source; falling back to native Revit.", parseMs);
                }
            }
        }

        if (mode == IfcIngestMode.FastOnly) {
            return FailedExtraction(fileSha, rawBytes.LongLength, schema, "ifc-unsupported-geometry",
                "External IFC contains geometry requiring helper or native Revit; fast-only mode fell back to native Revit.", parseMs);
        }

        // Tier 2: Packaged separate-process IfcOpenShell helper over an immutable scratch copy of rawBytes.
        if (rawBytes.LongLength > helperMaxFileBytes) {
            return FailedExtraction(fileSha, rawBytes.LongLength, schema, "ifc-size-exceeds-helper-cap",
                $"External IFC ({rawBytes.LongLength} bytes) exceeds helper memory-safety cap ({helperMaxFileBytes} bytes); falling back to native Revit.", parseMs);
        }
        if (invokeHelper is null) {
            return FailedExtraction(fileSha, rawBytes.LongLength, schema, "ifc-helper-unavailable",
                "Packaged IfcOpenShell helper is unavailable on this host; falling back to native Revit.", parseMs);
        }

        var rem = remainingSeconds();
        if (rem < 1.0) {
            return FailedExtraction(fileSha, rawBytes.LongLength, schema, "ifc-deadline-exceeded",
                "Remaining deadline is insufficient for helper extraction; falling back to native Revit.", parseMs);
        }

        var helperResult = invokeHelper(rawBytes, fileSha, localScopeBoxes, threads, rem, cancellation);
        var helperMs = helperResult.ElapsedMs;
        var helperRss = helperResult.Output?.VmRssBytes ?? 0;
        if (!helperResult.Succeeded || helperResult.Output is not { } output) {
            return FailedExtraction(fileSha, rawBytes.LongLength, schema,
                helperResult.FallbackReason ?? "ifc-helper-failed",
                helperResult.Diagnostic ?? "Packaged IfcOpenShell helper failed; falling back to native Revit.",
                parseMs, helperMs, helperRss);
        }

        var helperVer = $"{output.HelperVersion} (ifcopenshell {output.IfcOpenShellVersion})";
        if (!string.Equals(output.FileSha256, fileSha, StringComparison.OrdinalIgnoreCase)) {
            return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-helper-digest-mismatch",
                "Helper reported a different SHA-256 than the immutable input copy; falling back to native Revit.",
                parseMs, helperMs, helperRss, helperVer);
        }
        if (output.TimedOut) {
            return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-helper-timeout",
                "Packaged IfcOpenShell helper timed out before completing extraction; falling back to native Revit.",
                parseMs, helperMs, helperRss, helperVer);
        }
        var dupSet = new HashSet<string>(output.DuplicateGlobalIds ?? [], StringComparer.Ordinal);
        if (requestedGuids.Any(dupSet.Contains)) {
            return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-duplicate-guid",
                "Requested IFC GlobalId appeared on multiple physical products in the external IFC file; falling back to native Revit.",
                parseMs, helperMs, helperRss, helperVer);
        }
        if (output.MalformedRowCount > 0 || output.MissingChunkCount > 0 || output.EmittedElements != output.Elements.Count
            || double.IsNaN(output.MesherLinearDeflectionFt) || double.IsInfinity(output.MesherLinearDeflectionFt)
            || output.MesherLinearDeflectionFt < 0.0 || output.MesherLinearDeflectionFt > MaxDeclaredMesherDeflectionFt) {
            return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-helper-corrupt-output",
                "Packaged IfcOpenShell helper manifest had malformed, missing, truncated, or invalid deflection metadata; falling back to native Revit.",
                parseMs, helperMs, helperRss, helperVer);
        }
        if (output.AcquiredElements == 0) {
            return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-helper-empty-output",
                "Packaged IfcOpenShell helper produced zero acquired elements; falling back to native Revit.",
                parseMs, helperMs, helperRss, helperVer);
        }
        if (output.UnidentifiedProductCount > 0 || output.IteratorErrorCount > 0 || output.FailedElements.Count > 0) {
            return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-helper-partial",
                "Packaged IfcOpenShell helper reported omitted, unidentified, duplicate, or errored products; falling back to native Revit.",
                parseMs, helperMs, helperRss, helperVer);
        }

        var extractedMap = new Dictionary<string, ExtractedGeometry>(StringComparer.Ordinal);
        foreach (var el in output.Elements) {
            if (!requestedGuids.Contains(el.GlobalId)) continue;
            if (extractedMap.ContainsKey(el.GlobalId)) {
                return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-duplicate-guid",
                    "Helper emitted duplicate rows for a requested IFC GlobalId; falling back to native Revit.",
                    parseMs, helperMs, helperRss, helperVer);
            }
            if (!output.Chunks.TryGetValue(el.ChunkSha256, out var chunkBytes)) {
                return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-helper-corrupt-output",
                    "Helper chunk bytes were missing for a requested element; falling back to native Revit.",
                    parseMs, helperMs, helperRss, helperVer);
            }
            var dummyKey = new ObservationKey("ifc-helper", el.GlobalId, SourceVersionFor(fileSha), RepresentationKind.IfcDirectMesh);
            var dummyRef = new GeometryChunkRef(el.ChunkSha256, el.ChunkBytes, dummyKey, el.Category,
                GeometryCoordinatePrecision.Float32, 1, el.TriangleCount);
            if (!SpaceGeometryChunkCodec.TryDecodeVerified(chunkBytes, dummyRef, out var decoded, out _) || decoded is null || decoded.Triangles.Length == 0) {
                return FailedExtraction(fileSha, rawBytes.LongLength, output.Schema, "ifc-helper-corrupt-output",
                    "Helper chunk bytes failed PESG v1 verification; falling back to native Revit.",
                    parseMs, helperMs, helperRss, helperVer);
            }
            extractedMap[el.GlobalId] = new ExtractedGeometry(el.GlobalId, el.LocalBox, decoded.Triangles);
        }

        return new FileExtractionResult(
            true, IfcIngestRoute.IfcOpenShellHelper, fileSha, rawBytes.LongLength, output.Schema, helperVer,
            null, null, extractedMap, parseMs, helperMs, helperRss, output.MesherLinearDeflectionFt);
    }

    private static (Triangle3[] Triangles, Aabb Box) ApplyRigidFrame(Frame3 ifcToLink, Triangle3[] sourceTriangles) {
        if (IsIdentityFrame(ifcToLink)) {
            var idBox = Aabb.Empty;
            for (var i = 0; i < sourceTriangles.Length; i++) {
                var t = sourceTriangles[i];
                idBox = idBox.Include(t.A).Include(t.B).Include(t.C);
            }
            return (sourceTriangles, idBox);
        }
        var outTris = new Triangle3[sourceTriangles.Length];
        var box = Aabb.Empty;
        for (var i = 0; i < sourceTriangles.Length; i++) {
            var t = sourceTriangles[i];
            var a = ifcToLink.Point(t.A);
            var b = ifcToLink.Point(t.B);
            var c = ifcToLink.Point(t.C);
            outTris[i] = new Triangle3(a, b, c);
            box = box.Include(a).Include(b).Include(c);
        }
        return (outTris, box);
    }

    private static bool IsIdentityFrame(Frame3 f) =>
        Math.Abs(f.Origin.X) <= 1e-12 && Math.Abs(f.Origin.Y) <= 1e-12 && Math.Abs(f.Origin.Z) <= 1e-12
        && Math.Abs(f.X.X - 1.0) <= 1e-12 && Math.Abs(f.X.Y) <= 1e-12 && Math.Abs(f.X.Z) <= 1e-12
        && Math.Abs(f.Y.X) <= 1e-12 && Math.Abs(f.Y.Y - 1.0) <= 1e-12 && Math.Abs(f.Y.Z) <= 1e-12
        && Math.Abs(f.Z.X) <= 1e-12 && Math.Abs(f.Z.Y) <= 1e-12 && Math.Abs(f.Z.Z - 1.0) <= 1e-12;

    private static bool TryVerifyAuthoritativeFrame(
        IReadOnlyList<(IfcDirectPendingElement Pending, Aabb LinkLocalBox, Triangle3[] LinkLocalTriangles)> matched,
        double mesherLinearDeflectionFt,
        out string? error
    ) {
        error = null;
        if (matched.Count == 0) {
            error = "No elements matched for authoritative IFC-to-link frame verification.";
            return false;
        }

        // Strict per-axis verification under the authoritative rigid IFC-to-link transform ONLY:
        // never infer or fit a transform from boxes, and never let a large coordinate on one axis
        // inflate the numerical precision bound of another axis.
        for (var i = 0; i < matched.Count; i++) {
            var nb = matched[i].Pending.LocalBounds;
            var ib = matched[i].LinkLocalBox;
            var tolX = AxisBoundPrecisionFt(nb.MinX, nb.MaxX, mesherLinearDeflectionFt);
            var tolY = AxisBoundPrecisionFt(nb.MinY, nb.MaxY, mesherLinearDeflectionFt);
            var tolZ = AxisBoundPrecisionFt(nb.MinZ, nb.MaxZ, mesherLinearDeflectionFt);
            var errX = Math.Max(Math.Abs(nb.MinX - ib.MinX), Math.Abs(nb.MaxX - ib.MaxX));
            var errY = Math.Max(Math.Abs(nb.MinY - ib.MinY), Math.Abs(nb.MaxY - ib.MaxY));
            var errZ = Math.Max(Math.Abs(nb.MinZ - ib.MinZ), Math.Abs(nb.MaxZ - ib.MaxZ));
            if (errX > tolX || errY > tolY || errZ > tolZ) {
                error = $"External IFC bounds under authoritative IFC-to-link transform differed from Revit link bounds by (dX={errX:G4} vs {tolX:G4}, dY={errY:G4} vs {tolY:G4}, dZ={errZ:G4} vs {tolZ:G4}) ft; falling back to native Revit without inventing a shift.";
                return false;
            }
        }

        return true;
    }

    private static bool VerifyExternalFileUnchanged(string privatePath, long expectedLength, long expectedTicks, string expectedSha256) {
        try {
            if (!File.Exists(privatePath)) return false;
            var info = new FileInfo(privatePath);
            if (info.Length != expectedLength || info.LastWriteTimeUtc.Ticks != expectedTicks)
                return false;
            string currentSha;
            using (var sha = SHA256.Create())
            using (var fs = File.OpenRead(privatePath)) {
                var digest = sha.ComputeHash(fs);
                var sb = new StringBuilder(digest.Length * 2);
                for (var i = 0; i < digest.Length; i++) sb.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                currentSha = sb.ToString();
            }
            if (!string.Equals(currentSha, expectedSha256, StringComparison.OrdinalIgnoreCase))
                return false;
            var after = new FileInfo(privatePath);
            return after.Length == expectedLength && after.LastWriteTimeUtc.Ticks == expectedTicks;
        } catch {
            return false;
        }
    }

    private static (string Code, string Message)? ValidateInputs(
        SpaceObservationSnapshot snapshot,
        IfcDirectStagingManifest? manifest,
        string? outputStagingToken,
        out Dictionary<Placement, PlacedSourceSnapshot> sourceMap,
        out Dictionary<Placement, Frame3> framesByPlacement,
        out Dictionary<Placement, Frame3> ifcToLinkByPlacement,
        out Dictionary<Placement, long> ticksByPlacement
    ) {
        sourceMap = new Dictionary<Placement, PlacedSourceSnapshot>();
        framesByPlacement = new Dictionary<Placement, Frame3>();
        ifcToLinkByPlacement = new Dictionary<Placement, Frame3>();
        ticksByPlacement = new Dictionary<Placement, long>();

        if (outputStagingToken is not null && !IsValidStagingToken(outputStagingToken))
            return ("ifc-manifest-invalid", "OutputStagingToken must be 32 lowercase hex characters when supplied.");
        if (SpaceReplay.SnapshotDefect(snapshot) is { } snapDefect)
            return ("ifc-manifest-invalid", $"Base native snapshot is invalid: {snapDefect}");
        if (manifest is null || manifest.SchemaVersion != SpaceReplayProtocol.SchemaVersion)
            return ("ifc-manifest-invalid", "Private direct-IFC staging manifest is missing or has an unsupported schema version.");
        if (manifest.HostDocumentKey != snapshot.Basis.HostDocumentKey
            || manifest.HostFence != snapshot.Basis.Fence
            || manifest.HostRevision != snapshot.Basis.Revision)
            return ("ifc-manifest-invalid", "Private direct-IFC staging manifest does not match the native snapshot's host basis.");
        if (manifest.Sources is not { Count: > 0 })
            return ("ifc-manifest-invalid", "Private direct-IFC staging manifest has no IFC sources to reconcile.");

        var basisByPlacement = snapshot.Basis.Sources.ToDictionary(s => s.Placement);
        foreach (var src in snapshot.Sources) sourceMap[src.Placement] = src;

        var seenPlacements = new HashSet<Placement>();
        foreach (var binding in manifest.Sources) {
            if (binding is null || binding.Placement is null || string.IsNullOrWhiteSpace(binding.Placement.LinkUniqueId))
                return ("ifc-manifest-invalid", "Direct-IFC source binding is missing a valid link placement.");
            if (!seenPlacements.Add(binding.Placement))
                return ("ifc-manifest-invalid", "Direct-IFC staging manifest lists a duplicate placement.");
            if (!basisByPlacement.TryGetValue(binding.Placement, out var obs) || obs.Availability != SceneSourceState.Loaded)
                return ("ifc-manifest-invalid", "Direct-IFC source binding does not match a loaded source in the native EvidenceBasis.");
            if (!sourceMap.TryGetValue(binding.Placement, out var placedSrc))
                return ("ifc-manifest-invalid", "Direct-IFC source binding has no matching PlacedSourceSnapshot.");
            if (placedSrc.SourceIndex != binding.SourceIndex
                || placedSrc.LinkInstanceId != binding.LinkInstanceId
                || !string.Equals(obs.Revision.Version ?? string.Empty, binding.LinkRevitVersion ?? string.Empty, StringComparison.Ordinal))
                return ("ifc-source-identity-mismatch", "Direct-IFC source binding disagrees with native SourceIndex, LinkInstanceId, or LinkRevitVersion.");
            if (obs.DocumentKey != binding.LinkDocumentKey
                || obs.Revision.Kind != RevisionKind.Observed
                || obs.Revision.ChangeRevision != binding.LinkChangeRevision
                || obs.Revision.Opening != binding.LinkFence)
                return ("ifc-manifest-invalid", "Direct-IFC source binding does not match the native EvidenceBasis opening or revision.");
            if (binding.ToHost is not { Count: 16 } || !Frame3.TryFromMatrix(binding.ToHost, out var frame) || !frame.IsRigid)
                return ("ifc-manifest-invalid", "Direct-IFC source binding transform is not a valid rigid 4x4 matrix.");
            if (obs.ToHost is not { Count: 16 } || !MatricesEqual(obs.ToHost, binding.ToHost))
                return ("ifc-manifest-invalid", "Direct-IFC source binding transform disagrees with the native EvidenceBasis transform.");
            framesByPlacement[binding.Placement] = frame;

            if (binding.FileLength <= 0 || !TryParsePositiveTicks(binding.FileLastWriteUtcTicks, out var parsedTicks))
                return ("ifc-manifest-invalid", "Direct-IFC source binding requires positive FileLength and lossless positive decimal FileLastWriteUtcTicks.");
            ticksByPlacement[binding.Placement] = parsedTicks;

            if (binding.AuthoritativeIfcToLinkTransform is not { Count: 16 }
                || string.IsNullOrWhiteSpace(binding.ImportTransformAuthority)
                || !Frame3.TryFromMatrix(binding.AuthoritativeIfcToLinkTransform, out var ifcToLink)
                || !ifcToLink.IsRigid)
                return ("ifc-import-transform-unavailable", "Direct-IFC source binding lacks an authoritative rigid IFC-to-link import transform; falling back to native Revit.");
            ifcToLinkByPlacement[binding.Placement] = ifcToLink;

            if (binding.Elements is not { Count: > 0 })
                return ("ifc-manifest-invalid", "Direct-IFC source binding has zero pending elements.");

            var nativeEls = placedSrc.Elements.ToDictionary(e => e.SubjectUniqueId, StringComparer.Ordinal);
            var seenUids = new HashSet<string>(StringComparer.Ordinal);
            var seenGids = new HashSet<string>(StringComparer.Ordinal);
            foreach (var el in binding.Elements) {
                if (el is null || string.IsNullOrWhiteSpace(el.SubjectUniqueId) || string.IsNullOrWhiteSpace(el.IfcGlobalId))
                    return ("ifc-manifest-invalid", "Direct-IFC pending element is missing Revit UniqueId or IFC GlobalId.");
                if (!seenUids.Add(el.SubjectUniqueId))
                    return ("ifc-manifest-invalid", "Direct-IFC source binding contains duplicate Revit UniqueIds.");
                if (!seenGids.Add(el.IfcGlobalId))
                    return ("ifc-manifest-invalid", "Direct-IFC source binding contains duplicate IFC GlobalIds.");
                if (!BoxCoverage.IsValid(el.LocalBounds) || !BoxCoverage.IsValid(el.HostBounds))
                    return ("ifc-manifest-invalid", "Direct-IFC pending element has invalid native bounds.");
                if (!nativeEls.TryGetValue(el.SubjectUniqueId, out var nativeEl) || nativeEl.ElementId != el.ElementId)
                    return ("ifc-manifest-invalid", "Direct-IFC pending element does not match the native snapshot's element inventory.");
                if (nativeEl.Outcome != AcquisitionOutcome.Approximate || !string.IsNullOrEmpty(nativeEl.ChunkSha256))
                    return ("ifc-manifest-invalid", "Direct-IFC pending element does not correspond to a pending approximate element in the native snapshot.");
            }
        }

        // Reverse reconciliation from Revit's native pending inventory: EVERY pending IfcLink placement
        // and EVERY pending IfcLink element row in the native snapshot MUST be explicitly present in the manifest.
        var manifestUidsByPlacement = manifest.Sources.ToDictionary(
            b => b.Placement,
            b => new HashSet<string>(b.Elements.Select(e => e.SubjectUniqueId), StringComparer.Ordinal));
        foreach (var src in snapshot.Sources) {
            if (src.Kind != SourceKind.IfcLink) continue;
            var pendingInNative = src.Elements
                .Where(e => e.Outcome == AcquisitionOutcome.Approximate
                    && string.IsNullOrEmpty(e.ChunkSha256)
                    && e.Run is null
                    && e.OrientedBox is null)
                .ToArray();
            if (pendingInNative.Length == 0) continue;
            if (!manifestUidsByPlacement.TryGetValue(src.Placement, out var manifestUids))
                return ("ifc-placement-omitted", "Native snapshot has a pending IFC link placement omitted from the private direct-IFC manifest.");
            foreach (var pendingEl in pendingInNative) {
                if (!manifestUids.Contains(pendingEl.SubjectUniqueId))
                    return ("ifc-row-omitted", "Native snapshot has a pending IFC link element row omitted from the private direct-IFC manifest.");
            }
        }

        return null;
    }

    private static IReadOnlyList<Aabb> ComputeUnionIfcBoxes(
        IReadOnlyList<IfcDirectSourceBinding> group,
        IReadOnlyDictionary<Placement, Frame3> ifcToLinkByPlacement
    ) {
        var box = Aabb.Empty;
        foreach (var b in group) {
            var linkToIfc = InvertRigid(ifcToLinkByPlacement[b.Placement]);
            foreach (var el in b.Elements)
                box = box.Union(TransformBounds(linkToIfc, el.LocalBounds));
        }
        if (box.MinX > box.MaxX) return [];
        var padX = AxisBoundPrecisionFt(box.MinX, box.MaxX, MaxDeclaredMesherDeflectionFt);
        var padY = AxisBoundPrecisionFt(box.MinY, box.MaxY, MaxDeclaredMesherDeflectionFt);
        var padZ = AxisBoundPrecisionFt(box.MinZ, box.MaxZ, MaxDeclaredMesherDeflectionFt);
        return [new Aabb(box.MinX - padX, box.MinY - padY, box.MinZ - padZ, box.MaxX + padX, box.MaxY + padY, box.MaxZ + padZ)];
    }

    private static bool MatricesEqual(IReadOnlyList<double> a, IReadOnlyList<double> b) {
        for (var i = 0; i < 16; i++)
            if (Math.Abs(a[i] - b[i]) > 1e-6) return false;
        return true;
    }

    private static FileExtractionResult FailedExtraction(
        string? sha, long bytes, string? schema, string fallbackReason, string detail,
        double parseMs = 0, double helperMs = 0, long helperRss = 0, string? helperVersion = null
    ) => new(false, IfcIngestRoute.NativeFallback, sha, bytes, schema, helperVersion,
        fallbackReason, detail, null, parseMs, helperMs, helperRss);

    private static SpaceReplayResponse NativeFallbackResponse(
        SpaceReplayProvenance provenance,
        Stopwatch clock,
        string fallbackReason,
        IReadOnlyList<string> reasons,
        IReadOnlyList<ReconcileIfcSourceReceipt> sources
    ) => new(
        SpaceReplayProtocol.SchemaVersion,
        SpaceReplayStatus.Answered,
        provenance,
        ReplayMs: clock.Elapsed.TotalMilliseconds,
        ReconcileIfcDirect: new ReconcileIfcDirectAnswer(
            Status: ReconcileIfcDirectStatus.NativeFallback,
            Route: IfcIngestRoute.NativeFallback,
            CanAuthorizeNativeClearanceOrWrite: false,
            FallbackReason: fallbackReason,
            Reasons: reasons,
            Sources: sources,
            Staging: null));
}
