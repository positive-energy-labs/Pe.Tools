using NUnit.Framework;
using Pe.Revit.Global.Ui;

namespace Pe.Shared.Tests;

[TestFixture]
public sealed class OneFindShortcutSeedTests {
    [TestCase(false, null, "AA#WW", true)]
    [TestCase(true, null, "AA#WW", false)]
    [TestCase(false, "Ctrl+F", "AA#WW", false)]
    [TestCase(false, null, "AA#qQ", false)]
    public void OneTimeSeedPreservesExistingPreferences(bool alreadySeeded, string? oneFindKeys, string otherKeys,
        bool shouldAssign) {
        var folder = Directory.CreateTempSubdirectory("pe-one-find-");
        try {
            var marker = Path.Combine(folder.FullName, "shortcut-seeded");
            if (alreadySeeded) File.WriteAllText(marker, "previous decision");
            var decision = ShortcutDefaultSeed.Decide(File.Exists(marker), "QQ", [oneFindKeys], [otherKeys]);
            var assignments = 0;

            var assigned = ShortcutDefaultSeed.Complete(marker, decision, () => assignments++);

            Assert.That(assigned, Is.EqualTo(shouldAssign));
            Assert.That(assignments, Is.EqualTo(shouldAssign ? 1 : 0));
            Assert.That(File.Exists(marker), Is.True);
            if (alreadySeeded) Assert.That(File.ReadAllText(marker), Is.EqualTo("previous decision"));
        } finally {
            folder.Delete(true);
        }
    }

    [Test]
    public void FailedPersistenceCanRetry() {
        var folder = Directory.CreateTempSubdirectory("pe-one-find-");
        try {
            var marker = Path.Combine(folder.FullName, "shortcut-seeded");
            Assert.Throws<IOException>(() => ShortcutDefaultSeed.Complete(marker, ShortcutSeedDecision.Assign,
                () => throw new IOException("Revit profile is locked")));
            Assert.That(File.Exists(marker), Is.False);
        } finally {
            folder.Delete(true);
        }
    }
}
