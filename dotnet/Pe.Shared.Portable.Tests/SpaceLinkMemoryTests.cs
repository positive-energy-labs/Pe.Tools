using System.IO;
using System.Text;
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
    public void ReprojectedPictureCarriesRememberedFlagWithNativeExactLabelAndComposePreservesIt() {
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
        var linkBox = new Aabb(3, 0, 0, 5, 2, 2);
        var reach = new Aabb(-10, -10, -10, 15, 15, 15);
        var focusChunk = SpaceGeometryChunkCodec.Encode(
            new ObservationKey(hostKey, "duct-1", "fv1", RepresentationKind.NativeMesh), "Ducts",
            [new PrimRow(0, 10, "duct-1", "Ducts", PrimKind.Mesh, focusBox, 1)],
            [new Triangle3(new Vec3(0, 0, 0), new Vec3(2, 0, 0), new Vec3(0, 2, 0))], GeometryCoordinatePrecision.Float32);
        var linkChunk = SpaceGeometryChunkCodec.Encode(
            new ObservationKey(linkKey, "beam-1", "lv1", RepresentationKind.NativeMesh), "Structural Framing",
            [new PrimRow(0, 20, "beam-1", "Structural Framing", PrimKind.Mesh, linkBox, 1)],
            [new Triangle3(new Vec3(3, 0, 0), new Vec3(5, 0, 0), new Vec3(3, 2, 0))], GeometryCoordinatePrecision.Float32);

        var rules = new SpaceCaptureRules([SourceKind.Host, SourceKind.RevitLink], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true);
        var search = new SpaceSearch([reach], SpaceDetail.Mesh, rules, []);
        var focusSubject = new SubjectExclusion(hostKey, hostPlacement, "duct-1");
        var snapRemembered = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion, "obs-rem", FixedAt, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, basis, [search], [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, hostPlacement, hostKey,
                    [new PlacedElementRef(10, "duct-1", focusChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Ducts")]),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, linkPlacement, linkKey,
                    [new PlacedElementRef(20, "beam-1", linkChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, linkBox, "Structural Framing")])
            ],
            [focusChunk.Ref, linkChunk.Ref],
            FocusReadings: [new FocusReading(focusSubject, FocusReadingStatus.Present, focusBox)],
            Remembered: true, RevitBuild: "2025:20250410", ExtractorVersion: "pe-space-native/1");
        var snapNative = snapRemembered with { ObservationId = "obs-nat", Remembered = false };

        var composed = SpaceReplay.Compose([snapNative, snapRemembered]);
        Assert.That(composed.Gap, Is.Null);
        Assert.That(composed.Snapshot!.Remembered, Is.True, "Composing a native and a remembered capture preserves Remembered.");
        Assert.That(SpaceReplay.Compose([snapNative, snapNative with { ObservationId = "obs-nat2" }]).Snapshot!.Remembered, Is.False);

        var req = new SceneReplayRequest([focusSubject], 5, SceneContextRepresentation.Meshes);
        var chunks = new Dictionary<string, byte[]> {
            [focusChunk.Ref.Sha256] = focusChunk.Bytes,
            [linkChunk.Ref.Sha256] = linkChunk.Bytes
        };
        var remResp = SpaceReplay.Execute(new SpaceReplayRequest(1, snapRemembered, new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: req)), chunks);
        var natResp = SpaceReplay.Execute(new SpaceReplayRequest(1, snapNative, new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: req)), chunks);

        Assert.That(remResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(natResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(remResp.Scene!.Artifact.Scene.Remembered, Is.True);
        Assert.That(natResp.Scene!.Artifact.Scene.Remembered, Is.False);
        Assert.That(remResp.Scene.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Exact));
        Assert.That(remResp.Scene.Artifact.Scene.Triangles, Is.EqualTo(natResp.Scene.Artifact.Scene.Triangles));

        // Verify SceneEncoder writes Remembered into PSC1 metadata identically to native except for the remembered flag.
        using var vertices = new MemoryStream();
        var cover = SpaceCoverage.Cover(basis, [new SearchedBox(reach, SpaceDetail.Mesh, rules, [])], new CoverageAsk(basis, reach, SpaceDetail.Mesh, rules, [reach], true));
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(focusChunk.Bytes, focusChunk.Ref, out var df, out _), Is.True);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(linkChunk.Bytes, linkChunk.Ref, out var dl, out _), Is.True);
        var projected = SceneProjector.Project(snapRemembered, new Dictionary<string, DecodedGeometryChunk> { [focusChunk.Ref.Sha256] = df!, [linkChunk.Ref.Sha256] = dl! }, req, cover.Covered!, vertices);
        using var psc1 = new MemoryStream();
        vertices.Position = 0;
        SceneEncoder.Write(projected.Metadata, vertices, psc1);
        var buf = psc1.ToArray();
        var jsonLen = BitConverter.ToInt32(buf, 4);
        var header = JObject.Parse(Encoding.UTF8.GetString(buf, 8, jsonLen));
        Assert.That((bool?)header["remembered"], Is.True);
        Assert.That((string?)header["completeness"]?["class"], Is.EqualTo("exact"));
    }
}
