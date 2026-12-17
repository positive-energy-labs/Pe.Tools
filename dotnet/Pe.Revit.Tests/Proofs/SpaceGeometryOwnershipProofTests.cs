using System.IO;
using System.Numerics;
using System.Runtime.CompilerServices;
using Newtonsoft.Json.Linq;
using Pe.Revit.Space;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Interrupted-write and corruption witnesses for the private Revit-to-host staging that replaced the disk pack at the J4
///     cutover (MAP test cuts: keep interrupted writes through cutover). Bytes are verified by length and SHA-256 in the receipt
///     and by <see cref="SpaceGeometryChunkCodec.TryDecodeVerified" />; an interrupted staging leaves no token folder.
/// </summary>
public sealed class SpaceGeometryOwnershipProofTests {
    [Test]
    public void StagedSnapshotAndChunksMatchTheirReceiptAndDecodeVerified() => InStagingRoot(root => {
        var export = Export(out var chunk);
        SpaceStagingReceipt receipt;
        string folder;
        using (var staging = SpaceStaging.Begin()) {
            folder = staging.Folder;
            staging.Snapshot(export);
            receipt = staging.Complete()!;
        }
        Assert.That(Directory.Exists(folder), Is.True, "A completed staging survives its operation for the host to ingest.");
        Assert.That(Path.GetDirectoryName(folder), Is.EqualTo(root), "The token names a folder under the host's own staging root.");
        Assert.That(receipt.Token, Does.Match("^[0-9a-f]{32}$"));
        Assert.That(receipt.Scene, Is.Null);
        var chunkPath = Path.Combine(folder, "chunks", chunk.Ref.Sha256 + ".pesg");
        Assert.That(receipt.Chunks.Single(), Is.EqualTo(new SpaceStagedFile(chunk.Ref.Sha256, chunk.Bytes.LongLength)));
        Assert.That(SpaceGeometryChunkCodec.ComputeSha256Hex(File.ReadAllBytes(chunkPath)), Is.EqualTo(chunk.Ref.Sha256));
        var snapshotBytes = File.ReadAllBytes(Path.Combine(folder, "snapshot.json"));
        Assert.That(receipt.Snapshot, Is.EqualTo(new SpaceStagedFile(SpaceGeometryChunkCodec.ComputeSha256Hex(snapshotBytes), snapshotBytes.LongLength)));
        Assert.That((string?)JObject.Parse(System.Text.Encoding.UTF8.GetString(snapshotBytes))["observationId"], Is.EqualTo(receipt.Token),
            "The staged snapshot names its token; the host stamps the authority observation id.");
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(File.ReadAllBytes(chunkPath), chunk.Ref, out var decoded, out _), Is.True);
        Assert.That(decoded!.Triangles.Single().B, Is.EqualTo(new Vec3(2, 0, 0)));
    });

    [Test]
    public void AFlippedSameLengthChunkByteFailsVerification() => InStagingRoot(root => {
        var export = Export(out var chunk);
        using var staging = SpaceStaging.Begin();
        staging.Snapshot(export);
        _ = staging.Complete();
        var path = Path.Combine(staging.Folder, "chunks", chunk.Ref.Sha256 + ".pesg");
        var bytes = File.ReadAllBytes(path);
        bytes[bytes.Length - 1] ^= 0x01;
        File.WriteAllBytes(path, bytes);
        Assert.That(new FileInfo(path).Length, Is.EqualTo(chunk.Ref.ByteLength), "Same length: only the digest can tell.");
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(bytes, chunk.Ref, out _, out var error), Is.False);
        Assert.That(error, Is.Not.Null.And.Not.Empty);
    });

    [TestCase("snapshot.json")]
    [TestCase("scene.psc1")]
    public void AnInterruptedStagingLeavesNoTokenFolder(string faulted) => InStagingRoot(root => {
        SpaceStaging.WriteFault = name => { if (name == faulted) throw new IOException("Simulated failed write of " + name); };
        try {
            Assert.Throws<IOException>(() => {
                using var staging = SpaceStaging.Begin();
                staging.Snapshot(Export(out _));
                staging.Scene(output => output.Write([0x50, 0x53, 0x43, 0x31], 0, 4));
                _ = staging.Complete();
            });
            Assert.That(Directory.EnumerateFileSystemEntries(root), Is.Empty, "Nothing of an interrupted staging remains for the host to read.");
        } finally { SpaceStaging.WriteFault = null; }
    });

    [Test]
    public void AStagingWithNothingStagedCompletesNullAndLeavesNoFolder() => InStagingRoot(root => {
        using (var staging = SpaceStaging.Begin()) Assert.That(staging.Complete(), Is.Null);
        Assert.That(Directory.EnumerateFileSystemEntries(root), Is.Empty);
    });

    private static void InStagingRoot(Action<string> proof) {
        var root = Path.Combine(Path.GetTempPath(), "pe-space-staging-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        SpaceStaging.RootOverride = root;
        try { proof(root); }
        finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    private static SpaceSnapshot.Export Export(out EncodedGeometryChunk chunk) {
        var fence = new DocumentOpenFence("inc", "open", 0);
        var placement = new Pe.Shared.RevitData.Space.Placement("host", null);
        var reach = new Aabb(0, 0, 0, 4, 4, 4);
        chunk = SpaceGeometryChunkCodec.Encode(new ObservationKey("host", "element", "v1", RepresentationKind.NativeMesh), "Generic Models",
            [new PrimRow(0, 7, "element", "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 2, 2, 0), 1)],
            [new Triangle3(new Vec3(0, 0, 0), new Vec3(2, 0, 0), new Vec3(0, 2, 0))], GeometryCoordinatePrecision.Float32);
        var region = new SearchedRegion("host", fence, 3, reach,
            new Resolved([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], reach, null, SpaceRepresentations.NativeMesh, true), [], []);
        var snapshot = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "", DateTime.UtcNow, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, new ObservationBasis(region.HostDocumentKey, region.Fence, region.Revision, region.Sources), [region], [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, placement, "host",
                [new PlacedElementRef(7, "element", chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)])],
            [chunk.Ref]);
        return new SpaceSnapshot.Export(snapshot, [chunk]);
    }

    [Test]
    public void PreparedWorldDoesNotSurviveItsOperation(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var reference = PrepareAndRelease(doc);
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            Assert.That(reference.IsAlive, Is.False, "Global change metadata must not retain World or its native documents and geometry.");
            Assert.That(SpaceView.Status(doc).Built, Is.False, "Status cannot prepare or retain a query world.");
        } finally { doc.Close(false); }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference PrepareAndRelease(Document doc) => new(SpaceWorld.Prepare(doc));
}
