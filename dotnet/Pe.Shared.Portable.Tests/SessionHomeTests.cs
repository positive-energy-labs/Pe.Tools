using Pe.Shared.Product;
using System.Diagnostics;
using System.Text.Json;

namespace Pe.Shared.Portable.Tests;

public sealed class SessionHomeTests {
    private string _folder = "";

    [SetUp]
    public void Folder() => this._folder = Directory.CreateTempSubdirectory("pe-session-é ").FullName;

    [TearDown]
    public void Remove() => Directory.Delete(this._folder, true);

    private string Lend(int ownerPid) {
        var home = Directory.CreateDirectory(Path.Combine(this._folder, "lent \"home\"".Replace('"', '\''))).FullName;
        File.WriteAllText(Path.Combine(this._folder, SessionHome.FileName), JsonSerializer.Serialize(new {
            productHome = home, sharedRoot = Path.Combine(this._folder, "drive"), sourceRoot = Path.Combine(this._folder, "checkout"), ownerPid,
        }));
        return home;
    }

    [Test]
    public void ALentHomeIsUsedWhileItsOwnerLivesAndTheHomeExists() {
        var home = this.Lend(Environment.ProcessId);
        Assert.That(SessionHome.Read(this._folder), Is.EqualTo(
            new LentHome(home, Path.Combine(this._folder, "drive"), Path.Combine(this._folder, "checkout"))));
        Directory.Delete(home);
        this.IsItsOwn();
    }

    [Test]
    public void OnlyASessionThatToolingStartedHasALentHome() {
        var home = this.Lend(Environment.ProcessId);
        try {
            LentHome.Begin(this._folder);
            Assert.That(LentHome.Current, Is.Null);
            File.WriteAllText(Path.Combine(this._folder, "tooling-session"), "");
            LentHome.Begin(this._folder);
            Assert.That(LentHome.Current?.User, Is.EqualTo(home));
        } finally {
            LentHome.Begin(null);
        }
    }

    [Test]
    public void WithoutALivingOwnerTheSessionUsesItsOwnFolder() {
        this.IsItsOwn();
        using var gone = Process.Start(new ProcessStartInfo("dotnet", "--version") { RedirectStandardOutput = true })!;
        gone.WaitForExit();
        this.Lend(gone.Id);
        this.IsItsOwn();
        File.WriteAllText(Path.Combine(this._folder, SessionHome.FileName), "{\"productHome\":");
        this.IsItsOwn();
    }

    [Test]
    public void AnOwnerTakesItsHomeBackWhileTheAddInReadsIt() {
        var done = false;
        var reads = Task.Run(() => { while (!Volatile.Read(ref done)) SessionHome.Read(this._folder); });
        try {
            foreach (var _ in Enumerable.Range(0, 300)) {
                this.Lend(Environment.ProcessId);
                Assert.DoesNotThrow(() => File.Delete(Path.Combine(this._folder, SessionHome.FileName)));
            }
        } finally {
            Volatile.Write(ref done, true);
            reads.Wait();
        }
    }

    private void IsItsOwn() {
        var home = SessionHome.Read(this._folder);
        Assert.That(new[] { home.User, home.Shared }, Is.All.StartsWith(this._folder + Path.DirectorySeparatorChar));
        Assert.That(home.SourceRoot, Is.Null);
    }
}
