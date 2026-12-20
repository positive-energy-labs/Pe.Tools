using System.Buffers.Binary;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>The geometry read split by source (host model, each link placement) that <c>SceneBudget</c> feeds from its
///     existing call, tick and private-bytes samples, and its trip through the scene receipt and PSC1 metadata.</summary>
public sealed class SceneSourceLedgerTests {
    private const long TicksPerSecond = 10_000_000;
    private static readonly Placement Host = new("host", null);
    private static readonly Placement LinkFirst = new("host", "link-instance-1");
    private static readonly Placement LinkSecond = new("host", "link-instance-2");

    /// <summary>Drives the ledger the way one scene call does: element reads per source, a span with no native
    ///     call (the IFC open, <c>ifcResolve</c>) and a final sample (<c>SceneBudget.Diagnostics</c>) taken outside any source.</summary>
    private static (SceneSourceLedger Ledger, int TotalCalls) Read() {
        var ledger = new SceneSourceLedger(startBytes: 1_000, TicksPerSecond);
        var total = 0;
        void Element(Placement p, int calls, long bytesAfter, long ticks) {
            ledger.Enter(p);
            for (var i = 0; i < calls; i++) { ledger.Call(); total++; }
            ledger.Sample(bytesAfter);
            ledger.Exit(ticks);
        }
        Element(Host, 3, 1_400, 20_000);
        Element(LinkFirst, 2, 1_900, 10_000);
        Element(Host, 1, 1_850, 5_000);
        Element(LinkSecond, 4, 2_850, 40_000);
        ledger.Enter(LinkFirst);
        ledger.Exit(7_500); // IFC open for the first instance only: time, no native call, no sample
        ledger.Sample(3_000);
        return (ledger, total);
    }

    [Test]
    public void EachPlacementKeepsItsOwnCallsTimeAndMemoryAndCallsSumToTheTotal() {
        var (ledger, total) = Read();
        var records = ledger.Records().ToDictionary(r => r.Placement);

        Assert.That(records.Keys, Is.EquivalentTo(new[] { Host, LinkFirst, LinkSecond }));
        Assert.That(records.Values.Sum(r => r.NativeCalls), Is.EqualTo(total));
        Assert.That(records[Host], Is.EqualTo(new SceneSourceWork(Host, 2.5, 4, 400 - 50)));
        // Two placements of one link document stay two sources.
        Assert.That(records[LinkFirst], Is.EqualTo(new SceneSourceWork(LinkFirst, 1.75, 2, 500)));
        Assert.That(records[LinkSecond], Is.EqualTo(new SceneSourceWork(LinkSecond, 4.0, 4, 1_000)));
        // The closing sample outside any source moves no source's memory.
        Assert.That(records.Values.Sum(r => r.MemoryBytes), Is.EqualTo(2_850 - 1_000));
    }

    [Test]
    public void SourceWithoutNativeCallsReportsItsTimeWithZeroCalls() {
        var ledger = new SceneSourceLedger(startBytes: 0, TicksPerSecond);
        ledger.Enter(LinkFirst);
        ledger.Exit(12_000);
        ledger.Call(); // no source open: lands nowhere
        Assert.That(ledger.Records(), Is.EqualTo(new[] { new SceneSourceWork(LinkFirst, 1.2, 0, 0) }));
    }

    [Test]
    public void SourcesTravelThroughTheReceiptAndPsc1Metadata() {
        var sources = Read().Ledger.Records();
        var bounds = new Aabb(0, 0, 0, 1, 1, 0);
        var evidence = new SpatialEvidence("host", 1, DateTime.UnixEpoch, SpatialEvidence.HostInternalFt,
            new([SourceKind.Host], [], [PrimKind.Mesh], [], []), [], [], []);
        var scene = new SceneMetadata("space-scene-v6", evidence, bounds, 0, [], [], 0, [], "focus", [],
            new(1, 1, 0, 0, NativeGeometryCalls: 11, Sources: sources), new(true, null, 0, null), [], new([], [], new(0, 0, 0)));

        var receipt = SceneEncoder.Receipt(scene, new SpaceStagedFile(new string('a', 64), 128));
        var wire = JObject.Parse(JsonConvert.SerializeObject(receipt, SpaceReplayProtocol.CreateJsonSettings()));
        var onWire = wire.SelectToken("scene.work.sources")!.ToObject<List<SceneSourceWork>>(JsonSerializer.Create(SpaceReplayProtocol.CreateJsonSettings()));
        Assert.That(onWire, Is.EqualTo(sources));
        Assert.That((string?)wire.SelectToken("scene.work.sources[1].placement.linkUniqueId"), Is.EqualTo("link-instance-1"));
        Assert.That((long?)wire.SelectToken("scene.work.sources[2].memoryBytes"), Is.EqualTo(1_000));
        Assert.That(wire.SelectToken("scene.work.sources[3]"), Is.Null);

        using var output = new MemoryStream();
        SceneEncoder.Write(scene, new MemoryStream(), output);
        var bytes = output.ToArray();
        var json = Encoding.UTF8.GetString(bytes, 8, BinaryPrimitives.ReadInt32LittleEndian(bytes.AsSpan(4)));
        Assert.That(JsonConvert.DeserializeObject<SceneMetadata>(json)!.Work.Sources, Is.EqualTo(sources));
    }
}
