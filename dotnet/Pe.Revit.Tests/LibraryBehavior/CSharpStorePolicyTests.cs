using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

[TestFixture]
public class CSharpStorePolicyTests {
    [Test]
    public void Truncated_geometry_segment_keeps_prior_segments() {
        var folder = Path.Combine(Path.GetTempPath(), "pe-pack-" + Guid.NewGuid().ToString("N"));
        try {
            using (var store = new LinkedGeometryStore(folder)) store.Read("first", () => new([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "empty", AcquisitionOutcome.Empty, AcquisitionReason.None)), 0);
            var path = Directory.GetFiles(folder, "*.pseg").Single();
            var prefix = new FileInfo(path).Length;
            using (var store = new LinkedGeometryStore(folder)) store.Read("torn", () => new([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "empty", AcquisitionOutcome.Empty, AcquisitionReason.None)), 0);
            var torn = Directory.GetFiles(folder, "*.pseg").Single(p => p != path);
            using (var stream = new FileStream(torn, FileMode.Open, FileAccess.Write)) stream.SetLength(stream.Length - 4);
            using (var store = new LinkedGeometryStore(folder).Open()) {
                Assert.That(File.Exists(torn), Is.False);
                Assert.That(new FileInfo(path).Length, Is.EqualTo(prefix));
                store.Read("first", () => throw new AssertionException("The complete prefix must stay cached"), 0);
                var captured = new LinkedGeometryStore.Geometry([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "empty", AcquisitionOutcome.Empty, AcquisitionReason.None));
                Assert.That(store.Read("torn", () => captured, 0), Is.SameAs(captured));
            }
        } finally { if (Directory.Exists(folder)) Directory.Delete(folder, true); }
    }

    [Test]
    public void Geometry_checksum_miss_discards_the_whole_segment() {
        var folder = Path.Combine(Path.GetTempPath(), "pe-pack-" + Guid.NewGuid().ToString("N"));
        try {
            using (var store = new LinkedGeometryStore(folder).Open()) {
                store.Read("bad", () => new([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "empty", AcquisitionOutcome.Empty, AcquisitionReason.None)), 0);
                store.Read("good", () => new([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "empty", AcquisitionOutcome.Empty, AcquisitionReason.None)), 0);
            }
            var path = Directory.GetFiles(folder, "*.pseg").Single();
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Write)) {
                stream.Position = 25; // First byte of the first record.
                stream.WriteByte(0xFF);
            }
            using (var store = new LinkedGeometryStore(folder).Open()) {
                var captured = new LinkedGeometryStore.Geometry([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "empty", AcquisitionOutcome.Empty, AcquisitionReason.None));
                Assert.That(store.Read("bad", () => captured, 0), Is.SameAs(captured));
                Assert.That(store.Stats.Discarded, Is.True, "A checksum failure is an identity anomaly: the whole segment is discarded");
                Assert.That(store.Read("good", () => captured, 0), Is.SameAs(captured), "Nothing more is served from a discarded segment");
            }
        } finally { if (Directory.Exists(folder)) Directory.Delete(folder, true); }
    }

    [Test]
    public void Unreadable_colors_are_kept_and_geometry_is_discarded() {
        var folder = Path.Combine(Path.GetTempPath(), "pe-policy-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try {
            var colors = Path.Combine(folder, "colors.json");
            File.WriteAllText(colors, "bad");
            Assert.That(DocumentColorLedger.ReadData(colors), Is.Null);
            Assert.That(File.ReadAllText(colors), Is.EqualTo("bad"));
            var pack = Path.Combine(folder, $"{Guid.NewGuid():N}.pseg");
            File.WriteAllText(pack, "bad");
            using (var store = new LinkedGeometryStore(folder).Open()) {
                Assert.That(File.Exists(pack), Is.False, "Unreadable segments are removed.");
                var captured = new LinkedGeometryStore.Geometry([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "empty", AcquisitionOutcome.Empty, AcquisitionReason.None));
                Assert.That(store.Read("test", () => captured, 0), Is.SameAs(captured));
            }
        } finally { Directory.Delete(folder, true); }
    }

    [Test]
    public void Unreadable_family_snapshot_is_discarded(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var path = FamilySnapshotStore.ResolveStorePath(document);
        try {
            File.WriteAllText(path, "{\"SchemaVersion\":99}");
            FamilySnapshotStore.WarmStart(document);
            Assert.That(File.Exists(path), Is.False);
        } finally {
            if (File.Exists(path)) File.Delete(path);
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
