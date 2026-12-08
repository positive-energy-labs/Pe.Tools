using NUnit.Framework;

namespace Pe.Host.Tray.Tests;

public class TrayCacheStampTests {
    private string _path = "";

    [SetUp]
    public void SetUp() => _path = Path.Combine(Path.GetTempPath(), $"tray-cache-version-{Guid.NewGuid():N}.json");

    [TearDown]
    public void TearDown() => File.Delete(_path);

    [Test]
    public void MissingStampClearsDiskCache() {
        Assert.That(TrayCacheStamp.ShouldClear(_path, "0.7.41", null), Is.True);
    }

    [Test]
    public void MatchingStampSkipsClearUnlessRecoveringAnUpdate() {
        TrayCacheStamp.Save(_path, "0.7.41");
        Assert.That(TrayCacheStamp.ShouldClear(_path, "0.7.41", null), Is.False);
        Assert.That(TrayCacheStamp.ShouldClear(_path, "0.7.41", Guid.NewGuid()), Is.True);
    }

    [Test]
    public void VersionChangeClearsDiskCache() {
        TrayCacheStamp.Save(_path, "0.7.40");
        Assert.That(TrayCacheStamp.ShouldClear(_path, "0.7.41", null), Is.True);
    }

    [Test]
    public void CorruptStampFailsSafeAndClearsDiskCache() {
        File.WriteAllText(_path, "not json");
        Assert.That(TrayCacheStamp.ShouldClear(_path, "0.7.41", null), Is.True);
    }
}
