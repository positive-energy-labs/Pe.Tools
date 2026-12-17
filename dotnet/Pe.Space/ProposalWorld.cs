namespace Pe.Space;

/// <summary>Why a proposal set cannot be applied: <see cref="SpaceReplayGapKind.UnsupportedQuestion" /> for a malformed set,
/// <see cref="SpaceReplayGapKind.ProposalUnresolved" /> for an edit the evidence cannot resolve.</summary>
internal sealed record ProposalFailure(
    SpaceReplayGapKind Kind,
    string? EditId,
    string Reason,
    Placement? Placement = null,
    string? SubjectUniqueId = null,
    SpaceReplayNeededFocus? NeededFocus = null
);

/// <summary>The triangle budget ran out before proposed geometry was drawn. A picture of an alternative never answers
/// without its proposals and never discloses one under an observed subject, so the refusal names the edit ids.</summary>
internal sealed class ProposalBudgetException(IReadOnlyList<string> editIds)
    : ArgumentException($"Proposed geometry ({string.Join(", ", editIds)}) does not fit maxTriangles; raise the budget or narrow the scene.") {
    internal IReadOnlyList<string> EditIds { get; } = editIds;
}

/// <summary>The one edited world every question reads: the verified snapshot with proposals applied, plus the chunk table
/// (observed chunks untouched, proposal chunks added under <c>proposal:&lt;edit id&gt;</c> keys that can never collide
/// with a lowercase hex digest).</summary>
internal sealed record ProposedWorld(
    SpaceObservationSnapshot Snapshot,
    Dictionary<string, GeometryChunkRef> ChunkRefs,
    Dictionary<string, DecodedGeometryChunk> Chunks
);

/// <summary>
///     Single owner of design-alternative spatial edits in <c>Pe.Space</c>. <see cref="Validate" /> refuses a malformed set
///     before any evidence is read; <see cref="Apply" /> runs once, after evidence verification, composition and chunk
///     decoding and before any box filter, coverage gate, BVH or scene projection, so every question kind sees one world.
///     Removed, replaced and moved originals leave their old positions. A moved subject keeps its verified chunk geometry
///     under the rigid delta, re-expressed in its own placement's local frame so every consumer places it exactly once.
///     Added and replacement shapes are tessellated closed solids. Nothing here touches searched boxes, coverage gaps or
///     omissions: proposals never create coverage.
/// </summary>
internal static class ProposalWorld {
    /// <summary>Case-safe key: chunk tables compare digests case-insensitively, edit ids compare ordinally.</summary>
    internal static string ChunkKey(string editId) =>
        "proposal:" + string.Concat(System.Text.Encoding.UTF8.GetBytes(editId).Select(b => b.ToString("x2")));

    internal static ProposalFailure? Validate(SpaceProposals proposals) {
        if (proposals.Edits is null) return Malformed(null, "proposals.edits is required.");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var subjects = new HashSet<(Placement, string)>();
        foreach (var edit in proposals.Edits) {
            if (edit is null || string.IsNullOrWhiteSpace(edit.Id)) return Malformed(null, "Every proposed edit needs a non-empty id.");
            if (!ids.Add(edit.Id)) return Malformed(edit.Id, $"Proposed edit id '{edit.Id}' is not unique.");
            if (!Enum.IsDefined(typeof(SpaceProposalEditKind), edit.Kind)) return Malformed(edit.Id, "Unknown proposed edit kind.");
            var (needsSubject, needsDelta, needsShape) = edit.Kind switch {
                SpaceProposalEditKind.Move => (true, true, false),
                SpaceProposalEditKind.Remove => (true, false, false),
                SpaceProposalEditKind.Replace => (true, false, true),
                _ => (false, false, true)
            };
            if ((edit.Subject is not null) != needsSubject || (edit.Delta is not null) != needsDelta || (edit.Shape is not null) != needsShape)
                return Malformed(edit.Id, $"A {Wire(edit.Kind)} edit takes {Fields(needsSubject, needsDelta, needsShape)} and nothing else.");
            if (edit.Subject is { } subject) {
                if (subject.Placement is null || string.IsNullOrWhiteSpace(subject.Placement.HostDocumentKey)
                    || (subject.Placement.LinkUniqueId is { } link && string.IsNullOrWhiteSpace(link))
                    || string.IsNullOrWhiteSpace(subject.UniqueId))
                    return Malformed(edit.Id, "subject needs a placement (hostDocumentKey, linkUniqueId or null) and a uniqueId.");
                if (!subjects.Add((subject.Placement, subject.UniqueId)))
                    return Malformed(edit.Id, $"Subject '{subject.UniqueId}' in placement '{SpaceReplay.FormatPlacement(subject.Placement)}' is targeted by more than one edit.");
            }
            if (edit.Delta is not null && !TryDelta(edit.Delta, out _))
                return new ProposalFailure(SpaceReplayGapKind.ProposalUnresolved, edit.Id,
                    "delta is not a proper rigid motion (16 finite column-major values, orthonormal, no reflection, affine bottom row).",
                    edit.Subject?.Placement, edit.Subject?.UniqueId);
            if (edit.Shape is not null && ProposalShapes.Validate(edit.Shape) is { } shapeError)
                return Malformed(edit.Id, shapeError);
        }
        return null;
    }

    /// <summary>A question's proposal exclusions must name edits of this request, and only filtered kinds read them: a route
    /// has no filter, and a scene draws the alternative whole.</summary>
    internal static ProposalFailure? ValidateExclusions(SpaceReplayQuestion? question, SpaceProposals? proposals) {
        if (question?.ProposalExclusions is not { } excluded) return null;
        if (question.Kind is SpaceReplayQuestionKind.Route or SpaceReplayQuestionKind.Scene)
            return new ProposalFailure(SpaceReplayGapKind.UnsupportedQuestion, null,
                $"proposalExclusions applies to filtered questions; a {question.Kind} question takes none.");
        var known = new HashSet<string>(proposals?.Edits?.Where(e => e is not null).Select(e => e.Id) ?? [], StringComparer.Ordinal);
        foreach (var id in excluded)
            if (id is null || !known.Contains(id))
                return new ProposalFailure(SpaceReplayGapKind.UnsupportedQuestion, id,
                    $"proposalExclusions names '{id}', which is not an edit of this request's proposals.");
        return null;
    }

    /// <summary>Resolves every edit against the observed evidence (never against another edit's result) and returns the
    /// edited world, or the first edit it cannot resolve. Call only after <see cref="Validate" /> passed.</summary>
    internal static (ProposedWorld? World, ProposalFailure? Failure) Apply(
        SpaceObservationSnapshot snapshot,
        Dictionary<string, GeometryChunkRef> chunkRefs,
        Dictionary<string, DecodedGeometryChunk> chunks,
        SpaceProposals proposals
    ) {
        var basis = snapshot.Basis;
        var sources = (snapshot.Sources ?? []).ToArray();
        var elements = sources.Select(s => (s.Elements ?? []).Cast<PlacedElementRef?>().ToList()).ToArray();
        var located = new Dictionary<(Placement, string), List<(int Source, int Element)>>();
        for (var s = 0; s < sources.Length; s++)
        for (var e = 0; e < elements[s].Count; e++) {
            var key = (sources[s].Placement, elements[s][e]!.SubjectUniqueId);
            if (!located.TryGetValue(key, out var list)) located[key] = list = [];
            list.Add((s, e));
        }
        var observed = basis.Sources.ToDictionary(o => o.Placement);
        var refs = new Dictionary<string, GeometryChunkRef>(chunkRefs, StringComparer.OrdinalIgnoreCase);
        var decoded = new Dictionary<string, DecodedGeometryChunk>(chunks, StringComparer.OrdinalIgnoreCase);
        var readings = (snapshot.FocusReadings ?? []).ToList();
        var added = new List<PlacedElementRef>();
        var hostIndex = Array.FindIndex(sources, s => s.Placement.LinkUniqueId is null);

        foreach (var edit in proposals.Edits) {
            var key = ChunkKey(edit.Id);
            if (edit.Kind == SpaceProposalEditKind.Add) {
                if (hostIndex < 0) return Unresolved(edit, "The evidence has no host source to add proposed geometry to.");
                var host = sources[hostIndex];
                var tris = ProposalShapes.Tessellate(edit.Shape!);
                var row = new PrimRow(host.SourceIndex, 0, "", edit.Shape!.Category, PrimKind.Solid, ProposalShapes.Bounds(tris), tris.Length) { Proposal = edit.Id };
                decoded[key] = new DecodedGeometryChunk(GeometryCoordinatePrecision.Float64, [row], tris, false);
                refs[key] = SyntheticRef(key, basis.HostDocumentKey, "", edit.Shape.Category, tris.Length);
                added.Add(new PlacedElementRef(0, "", key, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                    row.Box, edit.Shape.Category) { Proposal = edit.Id });
                continue;
            }

            var subject = edit.Subject!;
            if (!located.TryGetValue((subject.Placement, subject.UniqueId), out var hits))
                return Unresolved(edit, $"Subject '{subject.UniqueId}' in placement '{SpaceReplay.FormatPlacement(subject.Placement)}' is absent from the evidence.",
                    observed.TryGetValue(subject.Placement, out var where) && where.Availability == SceneSourceState.Loaded && where.DocumentKey is { } doc
                        ? new SpaceReplayNeededFocus([new SubjectExclusion(doc, subject.Placement, subject.UniqueId)], 0,
                            SceneContextRepresentation.Meshes, SpaceDetail.Mesh)
                        : null);
            if (hits.Count > 1) return Unresolved(edit, $"Subject '{subject.UniqueId}' appears {hits.Count} times in placement '{SpaceReplay.FormatPlacement(subject.Placement)}'.");
            var (si, ei) = hits[0];
            var src = sources[si];
            var el = elements[si][ei]!;
            if (el.Reason != AcquisitionReason.None || el.Outcome is not (AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty))
                return Unresolved(edit, $"Subject '{subject.UniqueId}' was observed but not acquired ({el.Outcome}/{el.Reason}); a proposal cannot stand in for missing evidence.");
            if (!observed.TryGetValue(src.Placement, out var obs) || !Frame3.TryFromMatrix(obs.ToHost, out var frame) || !frame.IsRigid)
                return Unresolved(edit, $"Placement '{SpaceReplay.FormatPlacement(src.Placement)}' has no rigid host frame.");
            var sourceDoc = obs.DocumentKey ?? src.DocumentKey ?? "";
            var toLocal = Inverse(frame);
            var readingSubject = new SubjectExclusion(sourceDoc, src.Placement, subject.UniqueId);

            switch (edit.Kind) {
                case SpaceProposalEditKind.Remove:
                    elements[si][ei] = null;
                    Rewrite(readingSubject, new FocusReading(readingSubject, FocusReadingStatus.ConfirmedAbsent) { RemovedByProposal = edit.Id });
                    break;
                case SpaceProposalEditKind.Move: {
                    TryDelta(edit.Delta!, out var delta);
                    string? chunkKey = null;
                    if (el.ChunkSha256 is { Length: > 0 } sha) {
                        if (!decoded.TryGetValue(sha, out var local) || !refs.TryGetValue(sha, out var observedRef))
                            return Unresolved(edit, $"Subject '{subject.UniqueId}' references chunk '{sha}' that was not verified.");
                        // Re-express the moved geometry in its own placement's frame: local' = F^-1 . D . F . local.
                        var motion = toLocal.Compose(delta.Compose(frame));
                        var moved = motion.PlaceRows(local.Rows, local.Triangles, src.SourceIndex, PlacementPrecision.Double, includeCurves: true);
                        decoded[key] = new DecodedGeometryChunk(local.Precision,
                            moved.Rows.Select(r => r with { Proposal = edit.Id }).ToArray(), moved.Triangles, local.HasCurves);
                        refs[key] = observedRef with { Sha256 = key };
                        chunkKey = key;
                    }
                    elements[si][ei] = el with {
                        ChunkSha256 = chunkKey,
                        HostBox = el.HostBox is { } hb ? delta.Bounds(new Vec3(hb.MinX, hb.MinY, hb.MinZ), new Vec3(hb.MaxX, hb.MaxY, hb.MaxZ)) : null,
                        Run = el.Run is { } run ? run with {
                            Start = delta.Point(Vec3.Of(run.Start)).ToArray(),
                            End = delta.Point(Vec3.Of(run.End)).ToArray(),
                            CrossSectionXAxis = delta.Vector(Vec3.Of(run.CrossSectionXAxis)).ToArray()
                        } : null,
                        OrientedBox = el.OrientedBox is { } ob ? ob with {
                            Center = delta.Point(Vec3.Of(ob.Center)).ToArray(),
                            AxisX = delta.Vector(Vec3.Of(ob.AxisX)).ToArray(),
                            AxisY = delta.Vector(Vec3.Of(ob.AxisY)).ToArray(),
                            AxisZ = delta.Vector(Vec3.Of(ob.AxisZ)).ToArray()
                        } : null,
                        Proposal = edit.Id
                    };
                    var current = readings.FirstOrDefault(r => Same(r.Subject, readingSubject));
                    if (current?.Bounds is { } rb)
                        Rewrite(readingSubject, current with { Bounds = delta.Bounds(new Vec3(rb.MinX, rb.MinY, rb.MinZ), new Vec3(rb.MaxX, rb.MaxY, rb.MaxZ)) });
                    break;
                }
                case SpaceProposalEditKind.Replace: {
                    var hostTris = ProposalShapes.Tessellate(edit.Shape!);
                    var hostBounds = ProposalShapes.Bounds(hostTris);
                    var row = new PrimRow(src.SourceIndex, el.ElementId, el.SubjectUniqueId, edit.Shape!.Category, PrimKind.Solid, hostBounds, hostTris.Length);
                    var local = toLocal.PlaceRows([row], hostTris, src.SourceIndex, PlacementPrecision.Double);
                    decoded[key] = new DecodedGeometryChunk(GeometryCoordinatePrecision.Float64,
                        local.Rows.Select(r => r with { Proposal = edit.Id }).ToArray(), local.Triangles, false);
                    refs[key] = SyntheticRef(key, sourceDoc, el.SubjectUniqueId, edit.Shape.Category, hostTris.Length);
                    elements[si][ei] = el with {
                        ChunkSha256 = key,
                        Outcome = AcquisitionOutcome.Acquired,
                        HostBox = hostBounds,
                        Category = edit.Shape.Category,
                        CategoryId = string.Equals(el.Category, edit.Shape.Category, StringComparison.OrdinalIgnoreCase) ? el.CategoryId : null,
                        HeightRole = null,
                        Run = null,
                        OrientedBox = null,
                        Proposal = edit.Id
                    };
                    if (readings.Any(r => Same(r.Subject, readingSubject)))
                        Rewrite(readingSubject, new FocusReading(readingSubject, FocusReadingStatus.Present, hostBounds));
                    break;
                }
            }
        }

        var editedSources = sources.Select((s, i) => s with {
            Elements = elements[i].Where(e => e is not null).Select(e => e!)
                .Concat(i == hostIndex ? added : []).ToArray()
        }).ToArray();
        var edited = snapshot with {
            Sources = editedSources,
            FocusReadings = snapshot.FocusReadings is null && readings.Count == 0 ? null : readings
        };
        return (new ProposedWorld(edited, refs, decoded), null);

        void Rewrite(SubjectExclusion who, FocusReading reading) {
            readings.RemoveAll(r => Same(r.Subject, who));
            readings.Add(reading);
        }
    }

    /// <summary>True for a proposed added shape: it has no observed subject, so it never joins acquisitions or omissions.</summary>
    internal static bool IsAddedShape(PlacedElementRef el) => el.Proposal is not null && el.SubjectUniqueId.Length == 0;

    /// <summary>True for a row of a proposed added shape (empty UniqueId, tagged with its edit).</summary>
    internal static bool IsAddedShape(PrimRow row) => row.Proposal is not null && row.UniqueId.Length == 0;

    private static bool Same(SubjectExclusion? a, SubjectExclusion b) =>
        a is not null && a.Placement == b.Placement && a.SubjectUniqueId == b.SubjectUniqueId;

    private static GeometryChunkRef SyntheticRef(string key, string documentKey, string uniqueId, string category, int triangles) =>
        new(key, 0, new ObservationKey(documentKey, uniqueId, key, RepresentationKind.NativeMesh), category,
            GeometryCoordinatePrecision.Float64, 1, triangles);

    private static bool TryDelta(IReadOnlyList<double> matrix, out Frame3 delta) =>
        Frame3.TryFromMatrix(matrix, out delta) && delta.IsRigid && !delta.Reflected;

    /// <summary>Inverse of a rigid frame: transpose the rotation, rotate the negated origin.</summary>
    private static Frame3 Inverse(Frame3 f) => new(
        new Vec3(-f.X.Dot(f.Origin), -f.Y.Dot(f.Origin), -f.Z.Dot(f.Origin)),
        new Vec3(f.X.X, f.Y.X, f.Z.X),
        new Vec3(f.X.Y, f.Y.Y, f.Z.Y),
        new Vec3(f.X.Z, f.Y.Z, f.Z.Z));

    private static ProposalFailure Malformed(string? editId, string reason) =>
        new(SpaceReplayGapKind.UnsupportedQuestion, editId, $"Invalid proposals: {reason}");

    private static (ProposedWorld? World, ProposalFailure? Failure) Unresolved(SpaceProposalEdit edit, string reason,
        SpaceReplayNeededFocus? focus = null) =>
        (null, new ProposalFailure(SpaceReplayGapKind.ProposalUnresolved, edit.Id, $"Proposed edit '{edit.Id}' cannot be resolved: {reason}",
            edit.Subject?.Placement, edit.Subject?.UniqueId, focus));

    private static string Wire(SpaceProposalEditKind kind) => kind.ToString().ToLowerInvariant();

    private static string Fields(bool subject, bool delta, bool shape) =>
        string.Join(" and ", new[] { subject ? "subject" : null, delta ? "delta" : null, shape ? "shape" : null }.Where(f => f is not null));
}
