using Newtonsoft.Json.Linq;
using Pe.App.Find;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.Product;

[TestFixture]
public sealed class FindShowMessageTests {
    [Test]
    public void Find_show_carries_the_exact_document_lifetime() {
        var payload = JObject.Parse(FindShowMessage.Serialize(4, "document-1", "session-1",
            new DocumentOpenFence("revit-1", "open-1", 3)));

        Assert.That(JToken.DeepEquals(payload, JObject.Parse("""
            {
              "kind": "pe.find.show",
              "seq": 4,
              "docKey": "document-1",
              "session": "session-1",
              "fence": { "incarnationId": "revit-1", "openId": "open-1", "keyEpoch": 3 }
            }
            """)), Is.True);
    }
}
