using Newtonsoft.Json.Linq;
using Pe.Shared.StorageRuntime;
using System.Text;

namespace Pe.Shared.Tests.Storage;

[TestFixture]
public class StoredFileTests {
    private string _folder = null!;
    [SetUp] public void SetUp() => Directory.CreateDirectory(_folder = Path.Combine(Path.GetTempPath(), "pe-stored-" + Guid.NewGuid().ToString("N")));
    [TearDown] public void TearDown() => Directory.Delete(_folder, true);

    [TestCase(StoredPolicy.Keep, true)]
    [TestCase(StoredPolicy.Discard, false)]
    public void Corrupt_file_obeys_its_class(StoredPolicy policy, bool remains) {
        var path = Path.Combine(_folder, "state.json");
        File.WriteAllText(path, "bad");
        Assert.That(StoredFile.Read(path, policy, "Fixture", text => JObject.Parse(text)), Is.Null);
        Assert.That(StoredFile.Read(path, policy, "Fixture", text => JObject.Parse(text)), Is.Null);
        Assert.That(File.Exists(path), Is.EqualTo(remains));
        if (remains) Assert.That(File.ReadAllText(path), Is.EqualTo("bad"));
    }

    [Test]
    public void Atomic_publish_refuses_duplicate_and_cleans_temporary_files() {
        var path = Path.Combine(_folder, "receipt.json");
        StoredFile.WriteAtomic(path, Encoding.UTF8.GetBytes("first"));
        using (var reader = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read)) {
            Assert.Throws<IOException>(() => StoredFile.WriteAtomic(path, Encoding.UTF8.GetBytes("second")));
            Assert.That(reader.Length, Is.EqualTo(5));
        }
        Assert.That(File.ReadAllText(path), Is.EqualTo("first"));
        Assert.That(Directory.GetFiles(_folder), Is.EqualTo(new[] { path }));
        StoredFile.WriteAtomic(path, Encoding.UTF8.GetBytes("replacement"), overwrite: true);
        Assert.That(File.ReadAllText(path), Is.EqualTo("replacement"));
    }

    public class Usage { public int Count { get; set; } }
    public class TextUsage { public string Text { get; set; } = ""; }

    [TestCase("Ductwork, Level 1")]
    [TestCase("Ductwork \"Supply\"")]
    [TestCase("Ductwork\r\nLevel 1")]
    public void Csv_quotes_free_text_and_round_trips_two_rows(string key) {
        var csv = new Csv<TextUsage>(Path.Combine(_folder, "usage.csv"), "Fixture usage");
        var text = "comma, quote\" and\nnewline";
        Assert.That(csv.Write(new() { ["Plain"] = new() { Text = "plain" }, [key] = new() { Text = text } }), Is.Not.Empty);
        var rows = csv.Read();
        Assert.That(rows.Keys, Is.EquivalentTo(new[] { "Plain", key }));
        Assert.That(rows[key].Text, Is.EqualTo(text));
        Assert.That(File.Exists(csv.FilePath), Is.True);
    }

    [Test]
    public void Csv_write_IO_failure_keeps_published_bytes() {
        var path = Path.Combine(_folder, "usage.csv");
        var csv = new Csv<Usage>(path, "Fixture usage");
        File.WriteAllText(path, "Key,Count\nPlain,1\n");
        using (var held = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            Assert.That(csv.Write(new() { ["Plain"] = new() { Count = 2 } }), Is.Empty);
        Assert.That(File.ReadAllText(path), Does.Contain("Plain,1"));
    }

    [Test]
    public void Read_IO_failure_keeps_locked_bytes() {
        var path = Path.Combine(_folder, "state.json");
        File.WriteAllText(path, "{}");
        using (var held = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            Assert.That(StoredFile.Read(path, StoredPolicy.Discard, "Fixture", text => JObject.Parse(text)), Is.Null);
        Assert.That(File.ReadAllText(path), Is.EqualTo("{}"));
    }

    [Test]
    public void Atomic_replace_never_exposes_a_partial_file_to_a_concurrent_reader() {
        var path = Path.Combine(_folder, "output.json");
        var first = new string('a', 65536);
        var second = new string('b', 131072);
        StoredFile.WriteAtomic(path, Encoding.UTF8.GetBytes(first));
        using var started = new ManualResetEventSlim();
        var reads = 0;
        var writer = Task.Run(() => {
            started.Wait();
            for (var i = 0; i < 30; i++) {
                try { StoredFile.WriteAtomic(path, Encoding.UTF8.GetBytes(i % 2 == 0 ? second : first), overwrite: true); }
                catch (IOException) { } // Windows may refuse replacing a held file; the published bytes must survive.
            }
        });
        try {
            do {
                using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var reader = new StreamReader(stream);
                var text = reader.ReadToEnd();
                started.Set();
                Assert.That(text == first || text == second, Is.True, "A reader sees one complete published value");
                reads++;
            } while (!writer.IsCompleted);
        } finally { started.Set(); writer.GetAwaiter().GetResult(); }
        Assert.That(reads, Is.GreaterThan(0));
        StoredFile.WriteAtomic(path, Encoding.UTF8.GetBytes(second), overwrite: true);
        Assert.That(File.ReadAllText(path), Is.EqualTo(second));
    }

    [Test]
    public void Malformed_palette_value_discards_the_file_instead_of_returning_partial_rows() {
        var path = Path.Combine(_folder, "usage.csv");
        File.WriteAllText(path, "Key,Count\nvalid,1\nbroken,not-a-number\n");
        Assert.That(new Csv<Usage>(path, "Fixture usage").Read(), Is.Empty);
        Assert.That(File.Exists(path), Is.False);
    }
}
