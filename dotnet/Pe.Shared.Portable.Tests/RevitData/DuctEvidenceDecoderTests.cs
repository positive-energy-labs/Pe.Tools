using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Shared.Portable.Tests.RevitData;

/// <summary>
///     The duct evidence boundary through the real op decoder (<see cref="Op.ExecuteAsync" />, the one path every
///     `ducts.*` request takes into a native door). 0 is a real key epoch and a real revision, so an omitted one must not
///     decode as a matching 0: the decoder refuses it before any door runs. An explicit 0 survives a serializer that
///     drops defaults and decodes to evidence the judge accepts.
/// </summary>
[TestFixture]
public sealed class DuctEvidenceDecoderTests {
    private const string Key = "ducts.test.r4-evidence-decode";
    private static readonly DuctEvidenceOpening Opening = new("doc-key", "source-key", new DuctEvidenceFence("incarnation-1", "open-1", 0), 0);

    /// <summary>A test-only Read op whose request is a duct write: the decoder is the production one, the handler echoes.</summary>
    private sealed class Door {
        [Op(Key, OpSubject.None, OpTouches.Metadata, Does = "Test only: decode a duct apply request through the real op decoder and return it.")]
        private DuctApplyRequest Decode(DuctApplyRequest request) => request;
    }

    private static Op Decoder() {
        _ = OpRegistry.Bind(new Door());
        Assert.That(OpRegistry.TryGet(Key, out var op), Is.True);
        return op;
    }

    /// <summary>A real write request carrying one sealed read at epoch 0 and revision 0, as the product forwards it.</summary>
    private static JObject Wire() {
        var evidence = DuctEvidence.Seal(Opening, DuctEvidence.Absent, DuctEvidence.Authoritative, DuctEvidenceRoots.None,
            new Dictionary<string, string> { ["element:1"] = DuctEvidence.StateOf("duct") }, []);
        var request = new DuctApplyRequest(null, [], [], [], [], [], [], new DuctLossStore { Version = DuctLossStore.CurrentVersion },
            Expect: new DuctWriteExpect([evidence]));
        return JObject.Parse(RevitDataJson.Serialize(request));
    }

    private static JObject OpeningOf(JObject wire) => (JObject)wire["expect"]!["reads"]![0]!["opening"]!;

    [Test]
    public async Task An_explicit_zero_epoch_and_revision_cross_the_wire_and_the_decoded_evidence_is_accepted() {
        var wire = Wire();
        Assert.That(OpeningOf(wire)["revision"]?.Value<long>(), Is.EqualTo(0), "written even by a serializer that drops defaults");
        Assert.That(OpeningOf(wire)["fence"]!["keyEpoch"]?.Value<int>(), Is.EqualTo(0));
        var decoded = (DuctApplyRequest)(await Decoder().ExecuteAsync(wire.ToString(), null, null, CancellationToken.None))!;
        Assert.That(decoded.Expect!.Reads.Single().Opening, Is.EqualTo(Opening));
        var live = new DuctEvidenceCapture(new Dictionary<string, string> { ["element:1"] = DuctEvidence.StateOf("duct") }, []);
        Assert.That(DuctEvidenceJudge.Judge(decoded.Expect, Opening, DuctEvidence.Absent, live), Is.Empty);
    }

    [Test]
    public void An_omitted_key_epoch_is_refused_by_the_decoder_not_read_as_zero() {
        var wire = Wire();
        Assert.That(((JObject)OpeningOf(wire)["fence"]!).Remove("keyEpoch"), Is.True);
        var refused = Assert.ThrowsAsync<BridgeOperationException>(() => Decoder().ExecuteAsync(wire.ToString(), null, null, CancellationToken.None));
        Assert.That(refused!.Message, Does.Contain("keyEpoch").And.Contain("DuctApplyRequest"));
    }

    [Test]
    public void An_omitted_revision_is_refused_by_the_decoder_not_read_as_zero() {
        var wire = Wire();
        Assert.That(OpeningOf(wire).Remove("revision"), Is.True);
        var refused = Assert.ThrowsAsync<BridgeOperationException>(() => Decoder().ExecuteAsync(wire.ToString(), null, null, CancellationToken.None));
        Assert.That(refused!.Message, Does.Contain("revision").And.Contain("DuctApplyRequest"));
    }
}
