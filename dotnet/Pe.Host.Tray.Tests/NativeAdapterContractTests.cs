using System.Text.Json;
using NUnit.Framework;
using Pe.Host.Tray;

namespace Pe.Host.Tray.Tests;

public class NativeAdapterContractTests {
    [TestCase("""{"type":"chrome-ready"}""")]
    [TestCase("""{"type":"panel-pin","pinned":true}""")]
    [TestCase("""{"type":"panel-hide","unpinnedOnly":false}""")]
    [TestCase("""{"type":"navigate-history","direction":"back"}""")]
    [TestCase("""{"type":"open-window","url":"http://127.0.0.1/open"}""")]
    [TestCase("""{"type":"notice-card","height":400}""")]
    [TestCase("""{"type":"notice-hide"}""")]
    [TestCase("""{"type":"notice-panel"}""")]
    public void RendererCommandsUseTheGeneratedContract(string json) {
        using var value = JsonDocument.Parse(json);
        Assert.That(NativeAdapterContract.Accepts("renderer", value.RootElement), Is.True);
    }

    [TestCase("""{"type":"chrome-ready","unexpected":true}""")]
    [TestCase("""{"type":"notice-card","height":-1}""")]
    [TestCase("""{"type":"notice-card","height":1.5}""")]
    [TestCase("""{"type":"navigate-history","direction":"sideways"}""")]
    public void RendererCommandsRefuseMalformedFields(string json) {
        using var value = JsonDocument.Parse(json);
        Assert.That(NativeAdapterContract.Accepts("renderer", value.RootElement), Is.False);
    }

    [TestCase("""{"type":"notice","notice":null}""", true)]
    [TestCase("""{"type":"notice","notice":{"id":"n","revision":1,"title":"Notice","body":""}}""", false)]
    public void TheNativeAdapterOnlyTellsTheNoticeWebViewWhenItHides(string json, bool accepted) {
        using var value = JsonDocument.Parse(json);
        Assert.That(NativeAdapterContract.Accepts("native", value.RootElement), Is.EqualTo(accepted));
    }

    [Test]
    public void NativeSerializationRefusesAnUnknownMessage() =>
        Assert.Throws<InvalidOperationException>(() => NativeAdapterContract.SerializeNative(new { type = "unknown" }));

    [Test]
    public void JsonNumericAndStringRepresentationsDoNotChangeMessageMeaning() {
        using var value = JsonDocument.Parse("""{"type":"panel-\u0070in","pinned":false}""");
        Assert.That(NativeAdapterContract.Accepts("renderer", value.RootElement), Is.True);
    }
}
