using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.HostContracts.Bridge;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ProductOpReceiptWireTests {
    [Test]
    public void Sdk_result_preserves_touched_and_raw_evidence() {
        const string evidence = """{"documentKey":"project:test","elementIds":[17]}""";
        var run = new OpRun(new { Updated = 1 }, new Touched.Wrote(["Apply"], 0, 1, 0), evidence, null);

        var (result, touched, observed) = ProductOpDispatcher.SdkResult(run);

        Assert.That(JToken.DeepEquals(JToken.Parse(result), JObject.Parse("""{"updated":1}""")), Is.True);
        Assert.That(JToken.DeepEquals(JToken.Parse(touched!),
            JObject.Parse("""{"kind":"wrote","transactions":["Apply"],"added":0,"modified":1,"deleted":0}""")), Is.True);
        Assert.That(observed, Is.EqualTo(evidence));
        Assert.That(ProductOpDispatcher.SdkResult(run with { EvidenceJson = null }).EvidenceJson, Is.Null);
    }
}
