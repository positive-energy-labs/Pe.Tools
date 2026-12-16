using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;

namespace Pe.Revit.Tests;

[TestFixture]
public class CSharpStorePolicyTests {
    [Test]
    public void Unreadable_colors_are_kept() {
        var folder = Path.Combine(Path.GetTempPath(), "pe-policy-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try {
            var colors = Path.Combine(folder, "colors.json");
            File.WriteAllText(colors, "bad");
            Assert.That(DocumentColorLedger.ReadData(colors), Is.Null);
            Assert.That(File.ReadAllText(colors), Is.EqualTo("bad"));
        } finally { Directory.Delete(folder, true); }
    }

    [TestCase(1)]
    [TestCase(99)]
    public void Unreadable_family_snapshot_is_discarded(UIApplication uiApplication, int schemaVersion) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var path = FamilySnapshotStore.ResolveStorePath(document);
        try {
            File.WriteAllText(path, $"{{\"SchemaVersion\":{schemaVersion},\"BaseVersionGuid\":\"{Guid.Empty:D}\",\"Entries\":[]}}");
            FamilySnapshotStore.WarmStart(document);
            Assert.That(File.Exists(path), Is.False);
        } finally {
            if (File.Exists(path)) File.Delete(path);
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
