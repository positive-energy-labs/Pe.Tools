using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     What a scene's focus may claim. A focus the scene could not draw is never complete or exact; a focus
///     the observation never held is an outside-reach gap (so the host captures it), never a partial answer
///     drawn around something else; and naming one subject twice draws it once.
/// </summary>
[TestFixture]
public sealed class SceneFocusTruthTests {
    private const string Doc = "host-doc";
    private static readonly Placement Host = new(Doc, null);
    private static readonly DocumentOpenFence Fence = new("inc-1", "open-1", 0);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly Aabb PresentBox = new(0, 0, 0, 2, 2, 2);
    private static readonly Aabb ContextBox = new(3, 0, 0, 4, 2, 2);

    private static (SpaceObservationSnapshot Snapshot, Dictionary<string, DecodedGeometryChunk> Decoded, Dictionary<string, byte[]> Bytes) World() {
        var present = Box(101, "present", "Generic Models", PresentBox);
        var context = Box(102, "context", "Walls", ContextBox);
        var reach = PresentBox.Expand(8);
        var source = new SourceObservation(Host, Doc,
            new(RevisionKind.Observed, 9, "v1", null, Fence, new(Doc, "local", Fence, 9)), Identity, SceneSourceState.Loaded, "1");
        var region = new SearchedRegion(Doc, Fence, 9, reach,
            new Resolved([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], reach, [BoxCoverage.BoxCorners(reach)], "native-mesh", true),
            [], [source]);
        var snapshot = new SpaceObservationSnapshot(1, "obs-focus-truth", new DateTime(2026, 12, 17, 10, 0, 0, DateTimeKind.Utc),
            SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, region, [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, Host, Doc, [
                new PlacedElementRef(101, "present", present.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, PresentBox, "Generic Models"),
                new PlacedElementRef(102, "context", context.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, ContextBox, "Walls")
            ])],
            [present.Ref, context.Ref]);
        return (snapshot,
            new(StringComparer.OrdinalIgnoreCase) { [present.Ref.Sha256] = present.Decoded, [context.Ref.Sha256] = context.Decoded },
            new(StringComparer.OrdinalIgnoreCase) { [present.Ref.Sha256] = present.Bytes, [context.Ref.Sha256] = context.Bytes });
    }

    private static (GeometryChunkRef Ref, byte[] Bytes, DecodedGeometryChunk Decoded) Box(long id, string uniqueId, string category, Aabb box) {
        var c = box.Corners();
        int[][] quads = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
        var tris = quads.SelectMany(q => new[] { new Triangle3(c[q[0]], c[q[1]], c[q[2]], 0), new Triangle3(c[q[0]], c[q[2]], c[q[3]], 0) }).ToArray();
        var encoded = SpaceGeometryChunkCodec.Encode(new(Doc, uniqueId, $"v-{uniqueId}", RepresentationKind.NativeMesh), category,
            [new PrimRow(0, id, uniqueId, category, PrimKind.Solid, box, tris.Length)], tris, GeometryCoordinatePrecision.Float64);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(encoded.Bytes, encoded.Ref, out var decoded, out var error), Is.True, error);
        return (encoded.Ref, encoded.Bytes, decoded!);
    }

    private static SubjectExclusion Focus(string uniqueId) => new(Doc, Host, uniqueId);

    [TestCase(SceneContextRepresentation.Overview)]
    [TestCase(SceneContextRepresentation.None)]
    [TestCase(SceneContextRepresentation.Meshes)]
    public void A_focus_the_capture_could_not_draw_is_never_complete_or_exact(SceneContextRepresentation mode) {
        var (snapshot, decoded, _) = World();
        using var vertices = new MemoryStream();
        // What Scene.Write hands over for a UniqueId no element in the document has.
        var undrawn = new SceneUnavailableElement(0, "missing", null, "No element has this UniqueId in this document.");
        var projected = SceneProjector.Project(snapshot, decoded, new([Focus("present")], 4, mode), vertices,
            live: new(UndrawnFocus: [undrawn]));
        var completeness = projected.Metadata.Completeness;
        Assert.Multiple(() => {
            Assert.That(completeness.Complete, Is.False, "a named focus is missing");
            Assert.That(completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
            Assert.That(projected.AllFocusDrawn, Is.False);
            Assert.That(projected.MissingFocus.Select(f => f.SubjectUniqueId), Is.EqualTo(new[] { "missing" }));
            Assert.That(projected.Omissions, Has.Some.Matches<CoverageGap>(g => g.SubjectUniqueId == "missing" && g.Reason == CoverageReason.FailedGeometry));
            Assert.That(projected.Metadata.UnavailableElements, Has.Some.Matches<SceneUnavailableElement>(u => u.ElementId == 0 && u.UniqueId == "missing"));
        });
    }

    [TestCase(SceneContextRepresentation.Overview)]
    [TestCase(SceneContextRepresentation.None)]
    [TestCase(SceneContextRepresentation.Meshes)]
    public void A_focus_the_observation_never_held_is_an_outside_reach_gap(SceneContextRepresentation mode) {
        var (snapshot, _, bytes) = World();
        var response = SpaceReplay.Execute(new SpaceReplayRequest(1, snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: new([Focus("absent")], 4, mode))), bytes);
        Assert.Multiple(() => {
            Assert.That(response.Status, Is.EqualTo(SpaceReplayStatus.Gap), "never a scene drawn around other evidence");
            Assert.That(response.Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
            Assert.That(response.Gap?.NeededBox, Is.Null, "a focus scene names no box; the host captures its focus");
            Assert.That(response.Scene, Is.Null);
        });
    }

    [Test]
    public void Naming_one_subject_twice_draws_it_once() {
        var (snapshot, decoded, _) = World();
        using var once = new MemoryStream();
        using var twice = new MemoryStream();
        var single = SceneProjector.Project(snapshot, decoded, new([Focus("present")], 4, SceneContextRepresentation.None), once);
        var doubled = SceneProjector.Project(snapshot, decoded, new([Focus("present"), Focus("present")], 4, SceneContextRepresentation.None), twice);
        Assert.Multiple(() => {
            Assert.That(single.Metadata.Triangles, Is.EqualTo(12));
            Assert.That(doubled.Metadata.Triangles, Is.EqualTo(12), "one subject, one mesh");
            Assert.That(doubled.Metadata.Elements.Count(e => e.Focus), Is.EqualTo(1));
            Assert.That(doubled.AllFocusDrawn, Is.True);
            Assert.That(twice.ToArray(), Is.EqualTo(once.ToArray()));
        });
    }
}
