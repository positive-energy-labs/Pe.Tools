using System.Diagnostics;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;

namespace Pe.Space;

/// <summary>Portable offline spatial replay engine over immutable persisted observations and verified binary chunks.
/// Shared directly by <c>Pe.Space.Runner</c> (out-of-proc) and Revit C# scripts referencing <c>Pe.Space.dll</c> (in-proc).</summary>
public static partial class SpaceReplay {
    private static readonly JsonSerializerSettings StrictJsonSettings = SpaceReplayProtocol.CreateJsonSettings();

    /// <summary>Strict versioned JSON entrance shared by <c>Pe.Space.Runner</c> and portable tests.
    /// Enforces runner-wide <see cref="MissingMemberHandling.Error" />. Any JSON it cannot read (an unknown member, a malformed
    /// token, an out-of-range or fractional number) is a typed gap for this request, never an exception: a persistent
    /// <c>--serve</c> runner answers the frame and reads the next.</summary>
    public static SpaceReplayResponse ExecuteJson(
        string requestJson, IReadOnlyDictionary<string, byte[]> chunks, SpaceReplayCache? cache = null,
        Func<Action<Stream>, (SpaceStagedFile File, SpaceStagingReceipt? Receipt)>? stageScene = null,
        CancellationToken cancellation = default,
        Func<SpaceObservationSnapshot, IReadOnlyDictionary<string, byte[]>, ReconcileIfcDirectRequest, CancellationToken, SpaceReplayResponse>? reconcileIfcDirect = null
    ) {
        var clock = Stopwatch.StartNew();
        try {
            var parsed = JsonConvert.DeserializeObject<SpaceReplayRequest>(requestJson, StrictJsonSettings)
                ?? throw new JsonSerializationException("Deserialized SpaceReplayRequest was null.");
            return Execute(parsed, chunks, cache, stageScene, cancellation, reconcileIfcDirect);
        } catch (JsonException ex) {
            var path = ex switch { JsonSerializationException s => s.Path, JsonReaderException r => r.Path, _ => null };
            var isSnap = path is not null && (path.StartsWith("snapshot", StringComparison.OrdinalIgnoreCase)
                || path.StartsWith("additionalSnapshots", StringComparison.OrdinalIgnoreCase));
            return MakeGap(ExtractFallbackProvenance(requestJson), clock,
                isSnap ? SpaceReplayGapKind.InvalidSnapshot : SpaceReplayGapKind.UnsupportedQuestion, ex.Message);
        }
    }

    private static SpaceReplayProvenance ExtractFallbackProvenance(string requestJson) {
        try {
            if (JToken.Parse(requestJson) is not JObject root) return BuildProvenance(null);
            var primary = root["snapshot"] as JObject;
            var ids = new List<string>();
            if (primary?["observationId"]?.Value<string>() is { } pid) ids.Add(pid);
            if (root["additionalSnapshots"] is JArray addl)
                ids.AddRange(addl.OfType<JObject>().Select(o => o["observationId"]?.Value<string>() ?? string.Empty));
            var obsId = ids.Count switch { 0 => string.Empty, 1 => ids[0], _ => SpaceGeometryChunkCodec.ComputeSha256Hex(Encoding.UTF8.GetBytes(string.Join("|", ids))) };
            var basis = primary?["basis"] as JObject;
            var ruleVersion = primary?["ruleVersion"]?.Value<string>();
            return new SpaceReplayProvenance(obsId, default,
                basis?["hostDocumentKey"]?.Value<string>() ?? root["expectedDocumentKey"]?.Value<string>() ?? string.Empty,
                new DocumentOpenFence(string.Empty, string.Empty, 0),
                basis?["revision"]?.Value<long?>() ?? root["expectedRevision"]?.Value<long?>() ?? 0,
                string.IsNullOrWhiteSpace(ruleVersion) ? SpaceReplayProtocol.DefaultRuleVersion : ruleVersion!,
                primary?["schemaVersion"]?.Value<int?>() ?? 0, []);
        } catch { return BuildProvenance(null); }
    }

    public static SpaceReplayResponse Execute(
        SpaceReplayRequest request,
        IReadOnlyDictionary<string, byte[]> chunks,
        CancellationToken cancellation = default
    ) => Execute(request, chunks, cache: null, stageScene: null, cancellation);

    /// <summary>
    ///     Single replay dispatcher shared by in-process callers, one-shot CLI, and persistent <c>--serve</c>.
    ///     When <paramref name="cache" /> is provided, chunk bytes are still SHA-256 verified before any cache reuse.
    ///     When <paramref name="stageScene" /> is provided, <see cref="SpaceReplayQuestionKind.Scene" /> streams PSC1
    ///     bytes into private host staging and attaches the receipt on <see cref="SceneEvidence.Staging" />.
    ///     Every response to a request carrying <see cref="SpaceReplayRequest.Proposals" />, gaps included, echoes
    ///     <see cref="SpaceProposals.Sha256" /> as <see cref="SpaceReplayProvenance.ProposalsSha256" /> and the question's
    ///     <see cref="SpaceReplayQuestion.ProposalExclusions" /> as <see cref="SpaceReplayProvenance.ProposalExclusions" />.
    /// </summary>
    public static SpaceReplayResponse Execute(
        SpaceReplayRequest request,
        IReadOnlyDictionary<string, byte[]> chunks,
        SpaceReplayCache? cache,
        Func<Action<Stream>, (SpaceStagedFile File, SpaceStagingReceipt? Receipt)>? stageScene,
        CancellationToken cancellation = default,
        Func<SpaceObservationSnapshot, IReadOnlyDictionary<string, byte[]>, ReconcileIfcDirectRequest, CancellationToken, SpaceReplayResponse>? reconcileIfcDirect = null
    ) {
        var response = ExecuteCore(request, chunks, cache, stageScene, cancellation, reconcileIfcDirect);
        if (request.Proposals is not { } proposals) return response;
        string? digest;
        try { digest = proposals.Sha256(); } catch (ArgumentException) { digest = null; } // non-finite numbers: refused below, no canonical form
        return response with {
            Provenance = response.Provenance with { ProposalsSha256 = digest, ProposalExclusions = request.Question?.ProposalExclusions }
        };
    }

    private static SpaceReplayResponse ExecuteCore(
        SpaceReplayRequest request,
        IReadOnlyDictionary<string, byte[]> chunks,
        SpaceReplayCache? cache,
        Func<Action<Stream>, (SpaceStagedFile File, SpaceStagingReceipt? Receipt)>? stageScene,
        CancellationToken cancellation,
        Func<SpaceObservationSnapshot, IReadOnlyDictionary<string, byte[]>, ReconcileIfcDirectRequest, CancellationToken, SpaceReplayResponse>? reconcileIfcDirect
    ) {
        var clock = Stopwatch.StartNew();
        if (request is null) throw new ArgumentNullException(nameof(request));
        if (chunks is null) throw new ArgumentNullException(nameof(chunks));
        cancellation.ThrowIfCancellationRequested();

        if (request.SchemaVersion != SpaceReplayProtocol.SchemaVersion)
            return MakeGap(BuildProvenance(request.Snapshot, request.ExpectedDocumentKey, request.ExpectedFence, request.ExpectedRevision),
                clock, SpaceReplayGapKind.InvalidSnapshot,
                $"Unsupported replay schema version (request={request.SchemaVersion}, supported={SpaceReplayProtocol.SchemaVersion}).");

        if (request.Question?.Kind == SpaceReplayQuestionKind.ReconcileIfcDirect) {
            if (request.Snapshot is null)
                return MakeGap(BuildProvenance(null, request.ExpectedDocumentKey, request.ExpectedFence, request.ExpectedRevision),
                    clock, SpaceReplayGapKind.InvalidSnapshot, "reconcile-ifc-direct requires Revit's attested observation snapshot.");
            if (request.Question.ReconcileIfcDirect is not { } reconcileReq)
                return MakeGap(BuildProvenance(request.Snapshot),
                    clock, SpaceReplayGapKind.UnsupportedQuestion, "reconcile-ifc-direct question requires a reconcileIfcDirect payload.");
            if (reconcileIfcDirect is null)
                return MakeGap(BuildProvenance(request.Snapshot),
                    clock, SpaceReplayGapKind.UnsupportedQuestion, "reconcile-ifc-direct is only available through Pe.Space.Runner.");
            return reconcileIfcDirect(request.Snapshot, chunks, reconcileReq, cancellation);
        }

        // Malformed proposals are refused before any evidence is read, with or without a snapshot.
        if (request.Proposals is { } requested && ProposalWorld.Validate(requested) is { } malformed)
            return ProposalGap(BuildProvenance(request.Snapshot, request.ExpectedDocumentKey, request.ExpectedFence, request.ExpectedRevision),
                clock, malformed);
        if (ProposalWorld.ValidateExclusions(request.Question, request.Proposals) is { } badExclusion)
            return ProposalGap(BuildProvenance(request.Snapshot, request.ExpectedDocumentKey, request.ExpectedFence, request.ExpectedRevision),
                clock, badExclusion);

        var snapshot = request.Snapshot;
        if (snapshot is null)
            return ExecuteWithoutEvidence(request, chunks, clock);

        // Every additional snapshot is checked by Compose, which also checks this one again before any return.
        if (SnapshotDefect(snapshot) is { } defect)
            return MakeGap(BuildProvenance(snapshot), clock, SpaceReplayGapKind.InvalidSnapshot, defect);

        if (request.AdditionalSnapshots is { Count: > 0 } additional) {
            var all = new List<SpaceObservationSnapshot>(1 + additional.Count) { snapshot };
            all.AddRange(additional);
            var composed = Compose(all);
            if (composed.Snapshot is null) {
                var composedId = SpaceGeometryChunkCodec.ComputeSha256Hex(
                    Encoding.UTF8.GetBytes(string.Join("|", all.Select(s => s.ObservationId ?? string.Empty))));
                return new SpaceReplayResponse(
                    SpaceReplayProtocol.SchemaVersion,
                    SpaceReplayStatus.Gap,
                    BuildProvenance(snapshot) with { ObservationId = composedId },
                    composed.Gap,
                    ReplayMs: clock.Elapsed.TotalMilliseconds);
            }
            snapshot = composed.Snapshot;
        }

        var basis = snapshot.Basis;
        var provenance = BuildProvenance(snapshot);
        SpaceReplayResponse Gap(
            SpaceReplayGapKind kind,
            string reason,
            RegionGap? regionGap = null,
            string? chunkSha = null,
            Placement? placement = null,
            string? subjectUniqueId = null,
            Aabb? neededBox = null
        ) => MakeGap(provenance, clock, kind, reason, regionGap, chunkSha, placement, subjectUniqueId, neededBox);

        if (request.SchemaVersion != SpaceReplayProtocol.SchemaVersion || snapshot.SchemaVersion != SpaceReplayProtocol.SchemaVersion)
            return Gap(SpaceReplayGapKind.InvalidSnapshot,
                $"Unsupported replay schema version (request={request.SchemaVersion}, snapshot={snapshot.SchemaVersion}, supported={SpaceReplayProtocol.SchemaVersion}).");

        if (string.IsNullOrWhiteSpace(snapshot.ObservationId) || snapshot.ObservedAt == default)
            return Gap(SpaceReplayGapKind.InvalidSnapshot, "Observation snapshot is missing required identity or timestamp fields.");

        // 1. Caller expectations: refuse document/opening/revision/source mismatches explicitly (never mosaic revisions).
        if (request.ExpectedDocumentKey is not null && request.ExpectedDocumentKey != basis.HostDocumentKey)
            return Gap(SpaceReplayGapKind.OtherDocument,
                $"Observation document '{basis.HostDocumentKey}' does not match expected document '{request.ExpectedDocumentKey}'.",
                RegionGap.OtherDocument);
        if (request.ExpectedFence is not null && request.ExpectedFence != basis.Fence)
            return Gap(SpaceReplayGapKind.OtherOpening,
                "Observation opening fence does not match expected opening.",
                RegionGap.OtherOpening);
        if (request.ExpectedRevision is { } expectedRevision && expectedRevision != basis.Revision)
            return Gap(SpaceReplayGapKind.IncompatibleRevision,
                $"Observation revision {basis.Revision} does not match expected revision {expectedRevision}.",
                RegionGap.IncompleteInterval);
        if (request.ExpectedSources is not null && !SourceObservations.SameSources(basis.Sources, request.ExpectedSources))
            return Gap(SpaceReplayGapKind.IncompatibleRevision,
                "Observation sources, transforms, worksets, or revisions do not match expected sources.",
                RegionGap.IncompleteInterval);

        var question = request.Question;
        if (question is null)
            return Gap(SpaceReplayGapKind.UnsupportedQuestion, "Replay request has no question.");
        var isSceneQuestion = question.Kind == SpaceReplayQuestionKind.Scene;

        // 2. Source availability, basis completeness, and rigid-frame validation.
        // Clearance/routing/exploration questions fail closed on unloaded or nested sources;
        // scene projections keep missing sources visible and disclose them in Omissions & Completeness.
        if (!isSceneQuestion) {
            foreach (var source in basis.Sources) {
                if (source.Availability != SceneSourceState.Loaded)
                    return Gap(SpaceReplayGapKind.UnloadedSource,
                        source.Revision.Reason == RevisionUnavailableReason.Nested
                            ? $"Source placement '{FormatPlacement(source.Placement)}' is a nested attached link that was not acquired; clearance is unknown."
                            : $"Source placement '{FormatPlacement(source.Placement)}' is {source.Availability}; unloaded or unavailable sources cannot certify clearance.",
                        placement: source.Placement);
            }
        }

        if (!SourceObservations.HasBasis(basis.Sources, basis.HostDocumentKey!, basis.Revision, basis.Fence))
            return Gap(SpaceReplayGapKind.IncompleteBasis,
                "Observation lacks complete SDK DocumentBasisRef, valid transforms, or unique placements across sources.",
                RegionGap.IncompleteInterval);

        var sourceFrames = new Dictionary<Placement, (SourceObservation Obs, Frame3 Frame)>(basis.Sources.Count);
        foreach (var source in basis.Sources) {
            if (!Frame3.TryFromMatrix(source.ToHost, out var frame) || !frame.IsRigid
                || (source.Placement.LinkUniqueId is null && !frame.IsIdentity))
                return Gap(SpaceReplayGapKind.InvalidSnapshot,
                    $"Source placement '{FormatPlacement(source.Placement)}' has a non-rigid or non-identity host transform.",
                    placement: source.Placement);
            sourceFrames[source.Placement] = (source, frame);
        }

        // 3. Normalize supplied chunk map and verify+decode every chunk ONCE per digest.
        var suppliedChunks = new Dictionary<string, byte[]>(chunks.Count, StringComparer.OrdinalIgnoreCase);
        foreach (var pair in chunks) {
            cancellation.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(pair.Key) || pair.Value is null)
                return Gap(SpaceReplayGapKind.CorruptChunk, "Supplied chunk table contains an empty key or null byte payload.");
            var normalized = pair.Key.ToLowerInvariant();
            if (suppliedChunks.ContainsKey(normalized))
                return Gap(SpaceReplayGapKind.CorruptChunk, $"Duplicate chunk digest '{normalized}' supplied in input.", chunkSha: normalized);
            suppliedChunks[normalized] = pair.Value;
        }

        var chunkRefs = new Dictionary<string, GeometryChunkRef>(StringComparer.OrdinalIgnoreCase);
        var decodedChunks = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase);
        foreach (var chunkRef in snapshot.Chunks ?? []) {
            cancellation.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(chunkRef.Sha256))
                return Gap(SpaceReplayGapKind.InvalidSnapshot, "Snapshot chunk metadata has an empty SHA-256 digest.");
            var sha = chunkRef.Sha256.ToLowerInvariant();
            if (chunkRefs.ContainsKey(sha))
                return Gap(SpaceReplayGapKind.InvalidSnapshot, $"Duplicate chunk metadata entry for digest '{sha}'.", chunkSha: sha);
            chunkRefs[sha] = chunkRef;
            if (!suppliedChunks.TryGetValue(sha, out var rawBytes))
                return Gap(SpaceReplayGapKind.MissingChunk, $"Required geometry chunk '{sha}' was not supplied.", chunkSha: sha);
            var decodedOk = cache is not null
                ? cache.TryGetOrDecodeVerified(rawBytes, chunkRef, out var decoded, out var decodeError)
                : SpaceGeometryChunkCodec.TryDecodeVerified(rawBytes, chunkRef, out decoded, out decodeError);
            if (!decodedOk)
                return Gap(SpaceReplayGapKind.CorruptChunk, decodeError ?? $"Chunk '{sha}' failed verification.", chunkSha: sha);
            decodedChunks[sha] = decoded!;
        }

        // 3b. Apply proposals ONCE over the verified world, before any filtering, coverage, BVH or projection.
        if (request.Proposals is { } proposals) {
            var (world, unresolved) = ProposalWorld.Apply(snapshot, chunkRefs, decodedChunks, proposals);
            if (unresolved is not null) return ProposalGap(provenance, clock, unresolved);
            (snapshot, chunkRefs, decodedChunks) = (world!.Snapshot, world.ChunkRefs, world.Chunks);
        }

        // Scene projection uses the verified snapshot & decoded chunks directly through SceneProjector (one geometry substrate).
        if (isSceneQuestion)
            return ExecuteScene(snapshot, provenance, decodedChunks, question.Scene, stageScene, clock, cancellation);

        // 4. Validate placement inventory and apply each placement transform ONCE via Geometry.cs.
        var snapshotSources = snapshot.Sources ?? [];
        if (snapshotSources.Count != basis.Sources.Count)
            return Gap(SpaceReplayGapKind.InvalidSnapshot,
                $"Snapshot source count ({snapshotSources.Count}) does not match basis source count ({basis.Sources.Count}).");

        var seenPlacements = new HashSet<Placement>();
        var seenIndexes = new HashSet<int>();
        var replayedSources = new List<ReplayedSource>(snapshotSources.Count);
        var allAcquisitions = new List<Acquisition>();

        foreach (var src in snapshotSources) {
            cancellation.ThrowIfCancellationRequested();
            if (!seenIndexes.Add(src.SourceIndex) || !seenPlacements.Add(src.Placement)
                || !sourceFrames.TryGetValue(src.Placement, out var obsAndFrame))
                return Gap(SpaceReplayGapKind.InvalidSnapshot,
                    $"Snapshot source placement '{FormatPlacement(src.Placement)}' (index {src.SourceIndex}) does not match region sources.",
                    placement: src.Placement);

            var (obs, frame) = obsAndFrame;
            if ((src.Kind == SourceKind.Host) != (src.Placement.LinkUniqueId is null)
                || string.IsNullOrWhiteSpace(src.DocumentKey)
                || src.DocumentKey != obs.DocumentKey)
                return Gap(SpaceReplayGapKind.InvalidSnapshot,
                    $"Snapshot source kind or document key mismatch for placement '{FormatPlacement(src.Placement)}'.",
                    placement: src.Placement);

            var rows = new List<PrimRow>();
            var rowTriOffsets = new List<int>();
            var tris = new List<Triangle3>();
            var elements = new List<PlacedElementData>(src.Elements.Count);
            var seenSubjects = new HashSet<string>(StringComparer.Ordinal);

            foreach (var el in src.Elements) {
                cancellation.ThrowIfCancellationRequested();
                // A proposed added shape has no Revit identity and was never acquired: it joins no acquisition.
                var addedShape = ProposalWorld.IsAddedShape(el);
                if (!addedShape && (string.IsNullOrWhiteSpace(el.SubjectUniqueId) || !seenSubjects.Add(el.SubjectUniqueId)))
                    return Gap(SpaceReplayGapKind.InvalidSnapshot,
                        $"Duplicate or empty subject UniqueId in placement '{FormatPlacement(src.Placement)}'.",
                        placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                if (!addedShape) allAcquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId, el.Outcome, el.Reason));

                if (el.Outcome == AcquisitionOutcome.Empty && el.Reason == AcquisitionReason.None) {
                    if (el.ChunkSha256 is not null)
                        return Gap(SpaceReplayGapKind.InvalidSnapshot,
                            $"Empty acquisition for '{el.SubjectUniqueId}' unexpectedly references chunk '{el.ChunkSha256}'.",
                            placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);
                    elements.Add(new PlacedElementData(el, rows.Count, 0, tris.Count, 0, el.HostBox));
                    continue;
                }

                if (el.Outcome != AcquisitionOutcome.Acquired || el.Reason != AcquisitionReason.None) {
                    // Non-acquired/partial/failed element: never ignore; will gate reach below.
                    elements.Add(new PlacedElementData(el, rows.Count, 0, tris.Count, 0, el.HostBox));
                    continue;
                }

                if (string.IsNullOrWhiteSpace(el.ChunkSha256))
                    return Gap(SpaceReplayGapKind.MissingChunk,
                        $"Acquired element '{el.SubjectUniqueId}' is missing a chunk SHA-256 reference.",
                        placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                var sha = el.ChunkSha256!.ToLowerInvariant();
                if (!chunkRefs.TryGetValue(sha, out var chunkRef) || !decodedChunks.TryGetValue(sha, out var decoded))
                    return Gap(SpaceReplayGapKind.MissingChunk,
                        $"Geometry chunk '{sha}' referenced by '{el.SubjectUniqueId}' is missing from snapshot chunks.",
                        chunkSha: sha, placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                if (chunkRef.Key.SourceDocumentKey != obs.DocumentKey || chunkRef.Key.UniqueId != el.SubjectUniqueId)
                    return Gap(SpaceReplayGapKind.InvalidSnapshot,
                        $"Chunk '{sha}' identity ({chunkRef.Key.SourceDocumentKey}/{chunkRef.Key.UniqueId}) does not match placed element ({obs.DocumentKey}/{el.SubjectUniqueId}).",
                        chunkSha: sha, placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                var rowStart = rows.Count;
                var triStart = tris.Count;
                var placed = frame.PlaceRows(decoded.Rows, decoded.Triangles, src.SourceIndex,
                    PlacementPrecision.Double, includeCurves: true, primOffset: rowStart);

                var elementBox = Aabb.Empty;
                var offset = triStart;
                foreach (var placedRow in placed.Rows) {
                    rows.Add(placedRow);
                    rowTriOffsets.Add(offset);
                    offset += placedRow.Triangles;
                    if (placedRow.Triangles > 0) elementBox = elementBox.Union(placedRow.Box);
                }
                tris.AddRange(placed.Triangles);
                elements.Add(new PlacedElementData(el, rowStart, placed.Rows.Length, triStart, placed.Triangles.Length,
                    elementBox == Aabb.Empty ? el.HostBox : elementBox));
            }

            replayedSources.Add(new ReplayedSource(
                src.SourceIndex, src.Kind, src.Placement, src.DocumentKey!,
                rows.ToArray(), rowTriOffsets.ToArray(), tris.ToArray(), elements, src.LinkInstanceId));
        }

        // 5. Execute the requested question through ONE SpaceCoverage.Cover gate.
        var ctx = new ReplayContext(snapshot, provenance, replayedSources, allAcquisitions, clock, cancellation, question.ProposalExclusions);
        return question.Kind switch {
            SpaceReplayQuestionKind.Route => ExecuteRoute(ctx, question.Route),
            SpaceReplayQuestionKind.Clearance => ExecuteClearance(ctx, question.Clearance),
            SpaceReplayQuestionKind.Containment => ExecuteContainment(ctx, question.Containment),
            SpaceReplayQuestionKind.Corridor => ExecuteCorridor(ctx, question.Corridor),
            SpaceReplayQuestionKind.Census => ExecuteCensus(ctx, question.Census),
            SpaceReplayQuestionKind.Slice => ExecuteSlice(ctx, question.Slice),
            SpaceReplayQuestionKind.Probe => ExecuteProbe(ctx, question.Probe),
            SpaceReplayQuestionKind.Sweep => ExecuteSweep(ctx, question.Sweep),
            _ => Gap(SpaceReplayGapKind.UnsupportedQuestion, $"Unsupported replay question kind '{question.Kind}'.")
        };
    }

    private static SpaceReplayResponse ProposalGap(SpaceReplayProvenance provenance, Stopwatch clock, ProposalFailure failure) =>
        MakeGap(provenance, clock, failure.Kind, failure.Reason, placement: failure.Placement, subjectUniqueId: failure.SubjectUniqueId,
            neededFocus: failure.NeededFocus, neededDetail: failure.NeededFocus?.Detail, proposal: failure.EditId);

    /// <summary>
    ///     Zero-evidence replay (<see cref="SpaceReplayRequest.Snapshot" /> is null): missing evidence never implies
    ///     clearance, so this path always returns <see cref="SpaceReplayStatus.Gap" />. Valid questions whose geometry
    ///     determines a required host-feet box return <see cref="SpaceReplayGapKind.OutsideReach" /> naming that exact
    ///     <see cref="SpaceReplayGap.NeededBox" />; questions that cannot name a box without evidence (such as
    ///     focus-element scenes with no explicit bounds) return a box-less <see cref="SpaceReplayGapKind.OutsideReach" />
    ///     gap; malformed or unsupported questions return <see cref="SpaceReplayGapKind.UnsupportedQuestion" />.
    /// </summary>
    private static SpaceReplayResponse ExecuteWithoutEvidence(
        SpaceReplayRequest request,
        IReadOnlyDictionary<string, byte[]> chunks,
        Stopwatch clock
    ) {
        var provenance = BuildProvenance(null, request.ExpectedDocumentKey, request.ExpectedFence, request.ExpectedRevision);
        SpaceReplayResponse Gap(
            SpaceReplayGapKind kind,
            string reason,
            RegionGap? regionGap = null,
            Aabb? neededBox = null,
            SpaceReplayNeededFocus? neededFocus = null,
            SpaceDetail? neededDetail = null
        ) => MakeGap(provenance, clock, kind, reason, regionGap, neededBox: neededBox, neededFocus: neededFocus, neededDetail: neededDetail);

        if (request.AdditionalSnapshots is { Count: > 0 })
            return Gap(SpaceReplayGapKind.InvalidSnapshot, "AdditionalSnapshots cannot be supplied without a primary observation snapshot.");
        if (chunks.Count > 0)
            return Gap(SpaceReplayGapKind.InvalidSnapshot, "Geometry chunks cannot be supplied without an observation snapshot.");

        var question = request.Question;
        if (question is null)
            return Gap(SpaceReplayGapKind.UnsupportedQuestion, "Replay request has no question.");

        SpaceReplayResponse NeedBox(Aabb box, string label) =>
            Gap(SpaceReplayGapKind.OutsideReach,
                $"No retained observation covers the requested {label}.",
                RegionGap.OutsideReach,
                neededBox: box);

        switch (question.Kind) {
            case SpaceReplayQuestionKind.Route:
                return TryParseRoute(question.Route, out var router, out var routeErr)
                    ? NeedBox(router!.Corridor, "route corridor")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, routeErr!);
            case SpaceReplayQuestionKind.Clearance:
                return TryParseClearance(question.Clearance, out _, out var clearanceSweep, out _, out var clearanceErr)
                    ? NeedBox(clearanceSweep!.Scope, "sweep clearance reach")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, clearanceErr!);
            case SpaceReplayQuestionKind.Sweep:
                return TryParseSweepQuestion(question.Sweep, out _, out var sweep, out _, out var sweepErr)
                    ? NeedBox(sweep!.Scope, "sweep reach")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, sweepErr!);
            case SpaceReplayQuestionKind.Containment:
                return TryParseContainment(question.Containment, out _, out var pointBox, out _, out var containErr)
                    ? NeedBox(pointBox, "containment point")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, containErr!);
            case SpaceReplayQuestionKind.Corridor:
                return TryParseCorridor(question.Corridor, out var corridorBox, out _, out var corridorErr)
                    ? NeedBox(corridorBox, "corridor box")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, corridorErr!);
            case SpaceReplayQuestionKind.Census:
                return TryParseCensus(question.Census, out var censusBox, out _, out var censusErr)
                    ? NeedBox(censusBox, "census box")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, censusErr!);
            case SpaceReplayQuestionKind.Slice:
                return TryParseSlice(question.Slice, out _, out var slab, out _, out _, out var sliceErr)
                    ? NeedBox(slab, "slice band")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, sliceErr!);
            case SpaceReplayQuestionKind.Probe:
                return TryParseProbe(question.Probe, out _, out _, out _, out var column, out _, out var probeErr)
                    ? NeedBox(column, "vertical probe column")
                    : Gap(SpaceReplayGapKind.UnsupportedQuestion, probeErr!);
            case SpaceReplayQuestionKind.Scene: {
                if (!TryParseScene(question.Scene, out var sceneReq, out var sceneErr))
                    return Gap(SpaceReplayGapKind.UnsupportedQuestion, sceneErr!);
                var detail = DetailForSceneContext(sceneReq!.ContextRepresentation);
                var dedupFocus = DeduplicateFocus(sceneReq.Focus);
                if (dedupFocus.Count == 0 && sceneReq.Bounds is null && sceneReq.UnresolvedElementIds is { Count: > 0 })
                    return Gap(SpaceReplayGapKind.Omitted,
                        "No requested focus element could be resolved to a UniqueId.",
                        RegionGap.Omitted);
                if (sceneReq.Bounds is { } sceneBounds) {
                    var needFocus = dedupFocus.Count > 0
                        ? new SpaceReplayNeededFocus(dedupFocus, sceneReq.ContextPaddingFt, sceneReq.ContextRepresentation, detail)
                        : null;
                    return Gap(SpaceReplayGapKind.OutsideReach,
                        "No retained observation covers the requested scene bounds.",
                        RegionGap.OutsideReach,
                        neededBox: sceneBounds,
                        neededFocus: needFocus,
                        neededDetail: detail);
                }
                return Gap(SpaceReplayGapKind.OutsideReach,
                    "No retained observation covers the requested focus elements; a focus-element scene needs focus capture first.",
                    RegionGap.OutsideReach,
                    neededFocus: new SpaceReplayNeededFocus(dedupFocus, sceneReq.ContextPaddingFt, sceneReq.ContextRepresentation, detail),
                    neededDetail: detail);
            }
            default:
                return Gap(SpaceReplayGapKind.UnsupportedQuestion, $"Unsupported replay question kind '{question.Kind}'.");
        }
    }
}
