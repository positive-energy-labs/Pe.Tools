using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class OneFindContractTests {
    [TestCase(false, null, "closed-document")]
    [TestCase(true, "new-document", "previous-document")]
    [TestCase(true, null, null)]
    public async Task Find_refuses_a_stale_or_untracked_document_before_dispatch(
        bool hasDocument, string? openId, string? expectedOpenId) {
        var (frame, forward) = await ProductOpDispatcher.ExecuteFindAsync(
            hasDocument, openId, expectedOpenId, () => Task.FromResult((new JObject { ["verdict"] = "ok" }, true)));

        Assert.That((string?)frame["code"], Is.EqualTo("stale-fence"));
        Assert.That((string?)frame["verdict"], Is.EqualTo("refused"));
        Assert.That(forward, Is.False);
    }

    [TestCase(true, "a", "a")]
    public async Task Find_runs_when_the_document_fence_matches(bool hasDocument, string? openId, string? expectedOpenId) {
        var ran = false;
        var (frame, forward) = await ProductOpDispatcher.ExecuteFindAsync(
            hasDocument, openId, expectedOpenId, () => {
                ran = true;
                return Task.FromResult((new JObject { ["verdict"] = "ok" }, true));
            });

        Assert.That(ran, Is.True);
        Assert.That((string?)frame["verdict"], Is.EqualTo("ok"));
        Assert.That(forward, Is.True);
    }
}
