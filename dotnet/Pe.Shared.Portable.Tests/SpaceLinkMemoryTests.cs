using System.IO;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class SpaceLinkMemoryTests {
    private static readonly DocumentOpenFence HostFence = new("inc-mem", "open-host", 0);
    private static readonly DocumentOpenFence LinkFence = new("inc-mem", "open-link", 0);
    private static readonly DateTime FixedAt = new(2026, 12, 20, 12, 0, 0, DateTimeKind.Utc);

    [Test]
    public void DigestVerifiedChunkDecodeRoundTripsByteIdenticalAndRefusesTamper() {
        var key = new ObservationKey("link-doc", "beam-1", "v1", RepresentationKind.NativeMesh);
        var box = new Aabb(0, 0, 0, 2, 2, 2);
        var row = new PrimRow(0, 42, "beam-1", "Structural Framing", PrimKind.Mesh, box, 1);
        var tri = new Triangle3(new Vec3(0, 0, 0), new Vec3(2, 0, 0), new Vec3(0, 2, 0));

        var encoded = SpaceGeometryChunkCodec.Encode(key, "Structural Framing", [row], [tri], GeometryCoordinatePrecision.Float32);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(encoded.Bytes, encoded.Ref.Sha256, out var decoded, out var err), Is.True, err);
        Assert.That(decoded!.Rows, Has.Length.EqualTo(1));
        Assert.That(decoded.Rows[0].UniqueId, Is.EqualTo("beam-1"));
        Assert.That(decoded.Triangles, Has.Length.EqualTo(1));

        var reencoded = SpaceGeometryChunkCodec.Encode(key, "Structural Framing", decoded.Rows, decoded.Triangles, decoded.Precision);
        Assert.That(reencoded.Bytes, Is.EqualTo(encoded.Bytes), "Round-tripped chunk must be byte-identical.");
        Assert.That(reencoded.Ref.Sha256, Is.EqualTo(encoded.Ref.Sha256));

        var tampered = (byte[])encoded.Bytes.Clone();
        tampered[^1] ^= 0x01;
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(tampered, encoded.Ref.Sha256, out _, out var tamperErr), Is.False);
        Assert.That(tamperErr, Does.Contain("SHA-256 mismatch"));
    }

    [Test]
    public void TypedLookupRequestAndResponseRoundTripAndSingleReceiptFlagReflectsRememberedHits() {
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var key = new ObservationKey("link-doc", "beam-1", "v1", RepresentationKind.NativeMesh);
        var req = new SpaceLinkMemoryRequest("2025:20250410", "pe-space-native/mvid", "link-doc", "doc-ver/7", "0,12", [key]);
        var reqJson = JObject.Parse(JsonConvert.SerializeObject(req, settings));
        Assert.That((string?)reqJson["keys"]?[0]?["sourceDocumentKey"], Is.EqualTo("link-doc"));
        Assert.That((string?)reqJson["keys"]?[0]?["representation"], Is.EqualTo("native-mesh"));

        var box = new Aabb(0, 0, 0, 2, 2, 2);
        var encoded = SpaceGeometryChunkCodec.Encode(
            key, "Structural Framing",
            [new PrimRow(0, 42, "beam-1", "Structural Framing", PrimKind.Mesh, box, 1)],
            [new Triangle3(new Vec3(0, 0, 0), new Vec3(2, 0, 0), new Vec3(0, 2, 0))],
            GeometryCoordinatePrecision.Float32);
        var wireReply = new SpaceLinkMemoryResponse([new SpaceLinkMemoryHit(0, encoded.Ref.Sha256, encoded.Bytes)]);
        var roundTripped = JsonConvert.DeserializeObject<SpaceLinkMemoryResponse>(
            JsonConvert.SerializeObject(wireReply, settings), settings)!;
        Assert.That(roundTripped.Hits, Has.Count.EqualTo(1));
        Assert.That(roundTripped.Hits[0].Sha256, Is.EqualTo(encoded.Ref.Sha256));
        Assert.That(roundTripped.Hits[0].Bytes, Is.EqualTo(encoded.Bytes));

        // Receipt flag derives solely from Work.RememberedHits > 0; stored observation replay stays native (Remembered == false).
        var hostKey = "host-doc";
        var linkKey = "link-doc";
        var hostPlacement = new Placement(hostKey, null);
        var linkPlacement = new Placement(hostKey, "link-inst-1");
        var hostBasis = new DocumentBasisRef(hostKey, hostKey, HostFence, 1);
        var linkBasis = new DocumentBasisRef(linkKey, linkKey, LinkFence, 1);
        var identity = Frame3.Identity.ToMatrix();
        var sources = new[] {
            new SourceObservation(hostPlacement, hostKey, new SourceRevision(RevisionKind.Observed, 1, "hv/1", null, HostFence, hostBasis), identity, SceneSourceState.Loaded, ""),
            new SourceObservation(linkPlacement, linkKey, new SourceRevision(RevisionKind.Observed, 1, "lv/1", null, LinkFence, linkBasis), identity, SceneSourceState.Loaded, "0")
        };
        var basis = new EvidenceBasis(hostKey, HostFence, 1, sources);
        var focusBox = new Aabb(0, 0, 0, 2, 2, 2);
        var reach = new Aabb(-10, -10, -10, 15, 15, 15);
        var focusChunk = SpaceGeometryChunkCodec.Encode(
            new ObservationKey(hostKey, "duct-1", "fv1", RepresentationKind.NativeMesh), "Ducts",
            [new PrimRow(0, 10, "duct-1", "Ducts", PrimKind.Mesh, focusBox, 1)],
            [new Triangle3(new Vec3(0, 0, 0), new Vec3(2, 0, 0), new Vec3(0, 2, 0))], GeometryCoordinatePrecision.Float32);
        var rules = new SpaceCaptureRules([SourceKind.Host, SourceKind.RevitLink], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true);
        var search = new SpaceSearch([reach], SpaceDetail.Mesh, rules, []);
        var focusSubject = new SubjectExclusion(hostKey, hostPlacement, "duct-1");
        var snap = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion, "obs-nat", FixedAt, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, basis, [search], [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, hostPlacement, hostKey,
                    [new PlacedElementRef(10, "duct-1", focusChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Ducts")]),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, linkPlacement, linkKey,
                    [new PlacedElementRef(20, "beam-1", encoded.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, box, "Structural Framing")])
            ],
            [focusChunk.Ref, encoded.Ref],
            FocusReadings: [new FocusReading(focusSubject, FocusReadingStatus.Present, focusBox)],
            RevitBuild: "2025:20250410", ExtractorVersion: "pe-space-native/mvid");

        var replayReq = new SceneReplayRequest([focusSubject], 5, SceneContextRepresentation.Meshes);
        var chunks = new Dictionary<string, byte[]> { [focusChunk.Ref.Sha256] = focusChunk.Bytes, [encoded.Ref.Sha256] = encoded.Bytes };
        var replayed = SpaceReplay.Execute(new SpaceReplayRequest(1, snap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: replayReq)), chunks);
        Assert.That(replayed.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(replayed.Scene!.Artifact.Scene.Remembered, Is.False);
        Assert.That(replayed.Scene.Artifact.Scene.Work.RememberedHits, Is.EqualTo(0));
        Assert.That(replayed.Scene.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Exact));

        using var vertices = new MemoryStream();
        var cover = SpaceCoverage.Cover(basis, [new SearchedBox(reach, SpaceDetail.Mesh, rules, [])], new CoverageAsk(basis, reach, SpaceDetail.Mesh, rules, [reach], true));
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(focusChunk.Bytes, focusChunk.Ref, out var df, out _), Is.True);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(encoded.Bytes, encoded.Ref, out var dl, out _), Is.True);
        var projected = SceneProjector.Project(snap, new Dictionary<string, DecodedGeometryChunk> { [focusChunk.Ref.Sha256] = df!, [encoded.Ref.Sha256] = dl! }, replayReq, cover.Covered!, vertices);
        var staged = new SpaceStagedFile("a".PadLeft(64, 'a'), 128);
        Assert.That(SceneEncoder.Receipt(projected.Metadata, staged).Scene.Remembered, Is.False);
        Assert.That(SceneEncoder.Receipt(projected.Metadata with { Work = projected.Metadata.Work with { RememberedHits = 1 } }, staged).Scene.Remembered, Is.True);
    }
}
