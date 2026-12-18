using Pe.Shared.RevitData.Space;
using Pe.Space;
using static Pe.Shared.Portable.Tests.ProposalFixture;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class SyncImpactGeometryTests {
    private static SweepAnswer Replay(SweepClearanceRequest request, params Aabb[] boxes) {
        var chunks = boxes.Select((box, i) => Solid("host-doc", i + 1, $"beam-{i}", box, "Structural Framing")).ToArray();
        var rows = chunks.Select((chunk, i) => Acquired(i + 1, $"beam-{i}", chunk, boxes[i])).ToArray();
        var world = Snapshot([HostObs()], [new PlacedSourceSnapshot(0, SourceKind.Host, Host, "host-doc", rows)],
            chunks, new(-5, -5, -2, 40, 25, 16));
        var answer = Ask(new(SpaceReplayQuestionKind.Clearance, Clearance: request), null, world);
        Assert.That(answer.Status, Is.EqualTo(SpaceReplayStatus.Answered), answer.Gap?.Reason);
        return answer.Clearance!;
    }

    [Test]
    public void PenetrationAndNestedEnclosuresEachHaveAWitness() {
        var answer = Replay(new([[12, 15, 4], [18, 15, 4]], 0.5, 0.5, 0),
            new(14, 0, 0, 15, 20, 14), new(11, 0, 0, 19, 20, 14), new(10, 0, 0, 20, 20, 14));
        Assert.That(answer.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(answer.Obstructions!.Select(o => (o.Handle.UniqueId, o.SurfaceObservation)), Is.EquivalentTo(new[] {
            ("beam-0", "surface-witness"), ("beam-1", "enclosed-in-solid"), ("beam-2", "enclosed-in-solid")
        }));
    }
}
