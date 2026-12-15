using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using static Pe.Revit.Space.CorridorHistory;

namespace Pe.Shared.Tests;

[TestFixture]
public sealed class CorridorHistoryTests {
    private readonly string _root = Path.Combine(Path.GetTempPath(), "sweep-" + Guid.NewGuid().ToString("N"));

    [TearDown]
    public void Clean() { if (Directory.Exists(this._root)) Directory.Delete(this._root, true); }

    internal static Inputs Question() {
        var gap = new CoverageGap(new Placement("local", "unread"), null, CoverageReason.SourceUnread, 1);
        var basis = new SpatialEvidence("local", 3, DateTime.UtcNow, SpatialEvidence.HostInternalFt,
            new Resolved([SourceKind.Host], ["Walls"], [PrimKind.Solid], [], []),
            [new(new("local", null), "local", new(RevisionKind.Observed, 3, "saved", null),
                [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], SceneSourceState.Loaded),
             new(gap.Placement, null, new(RevisionKind.Unavailable, null, null, RevisionUnavailableReason.SourceUnread),
                [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], SceneSourceState.Unloaded)],
            [new(new("local", null), "wall", AcquisitionOutcome.Acquired, AcquisitionReason.None)], [gap]);
        var triangle = new Tri { A = new(2,-3,-3), B = new(2,3,-3), C = new(2,0,3), Prim = 0 };
        return new(Rules, new("process", "opening", 2), basis, [new(0,0,0), new(4,0,0), new(10,0,0)], 1, 1, 0.5,
            [new([new Handle("local", 5, "wall", null, "Walls", PrimKind.Solid)], [triangle])]);
    }

    [Test]
    public void Replay_rebuilds_a_surface_hit_and_preserves_unread_coverage_and_unknown() {
        var question = Question();
        var id = Keep(this._root, question);
        Assert.That(Keep(this._root, question), Is.EqualTo(id));
        var actual = Read(this._root, id);
        Assert.That(actual.Segments.Select(s => s.Verdict), Is.EqualTo(new[] { "HIT", "UNKNOWN" }));
        Assert.That(actual.Segments.First().Nearest?.UniqueId, Is.EqualTo("wall"));
        Assert.That(actual.Basis.Coverage, Is.EqualTo(question.Evidence.Coverage));
        Assert.That(actual.Opening, Is.EqualTo(question.Opening));
        Assert.That(actual.Basis.SameSources(question.Evidence), Is.True);
        var file = Path.Combine(this._root, id + ".json");
        File.WriteAllText(file, "torn");
        Assert.Throws<InvalidDataException>(() => Read(this._root, id));
        Assert.Throws<InvalidDataException>(() => Keep(this._root, question));
        File.Delete(file);
        Assert.Throws<FileNotFoundException>(() => Read(this._root, id));
    }

    [Test]
    public void Equal_gaps_keep_the_first_partition_in_capture_order() {
        var question = Question();
        var first = question.Parts.Single();
        var rival = first with { Subjects = [first.Subjects[0]! with { UniqueId = "rival" }] };
        foreach (var parts in new[] { new[] { first, rival }, new[] { rival, first } }) {
            var id = Keep(this._root, question with { Parts = parts });
            var hit = Read(this._root, id).Segments.First();
            Assert.That(hit.Nearest, Is.EqualTo(parts[0].Subjects[0]));
            Assert.That(hit.Verdict, Is.EqualTo("HIT"));
        }
    }

    [Test]
    public void Only_the_bounded_window_of_complete_inputs_is_replayable() {
        var original = Question();
        var ids = Enumerable.Range(1, Limit + 1).Select(i => Keep(this._root, original with { WidthFt = i })).ToList();
        var retained = Directory.GetFiles(this._root, "*.json").Select(Path.GetFileNameWithoutExtension).ToArray();
        Assert.That(retained, Has.Length.EqualTo(Limit));
        Assert.That(retained, Does.Contain(ids.Last()));
        foreach (var id in ids.Except(retained))
            Assert.Throws<FileNotFoundException>(() => Read(this._root, id!));
        Assert.Throws<InvalidDataException>(() => Keep(this._root,
            original with { Parts = [new([], new Tri[100_001])] }));
    }
}
