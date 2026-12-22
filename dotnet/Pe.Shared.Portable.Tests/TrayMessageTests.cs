using System.Text.Json;
using Pe.Host.Tray;

namespace Pe.Shared.Portable.Tests;

public class TrayMessageTests {
    private static bool Accepts(object value, bool notice) =>
        RendererMessage.Parse(JsonSerializer.SerializeToElement(value), notice) is not null;

    [Test]
    public void OnlyDeclaredFieldsMayAccompanyEachCommand() {
        const string url = "http://localhost/fans";
        foreach (var (message, notice, expected) in new (object, bool, RendererMessage)[] {
            (new { type = "chrome-ready" }, false, new RendererMessage.Ready()),
            (new { type = "panel-pin", pinned = false }, false, new RendererMessage.Pin(false)),
            (new { type = "panel-pin", pinned = true }, false, new RendererMessage.Pin(true)),
            (new { type = "panel-hide", unpinnedOnly = true }, false, new RendererMessage.Hide(true)),
            (new { type = "panel-hide", unpinnedOnly = false }, false, new RendererMessage.Hide(false)),
            (new { type = "open-window", url }, false, new RendererMessage.Open(url)),
            (new { type = "open-window", url }, true, new RendererMessage.Open(url)),
            (new { type = "notice-card", height = 0 }, true, new RendererMessage.Card(0)),
            (new { type = "notice-card", height = int.MaxValue }, true, new RendererMessage.Card(int.MaxValue)),
            (new { type = "notice-hide" }, true, new RendererMessage.Dismiss()),
            (new { type = "notice-panel" }, true, new RendererMessage.Expand(null)),
            (new { type = "notice-panel", url = "/fans" }, true, new RendererMessage.Expand("/fans"))
        }) {
            var body = JsonSerializer.SerializeToElement(message);
            Assert.That(RendererMessage.Parse(body, notice), Is.EqualTo(expected));
            if (expected is not RendererMessage.Open)
                Assert.That(RendererMessage.Parse(body, !notice), Is.Null);
            var extra = JsonSerializer.SerializeToNode(message)!.AsObject();
            extra.Add("unexpected", true);
            Assert.That(Accepts(extra, notice), Is.False, extra.ToString());
        }
    }

    [Test]
    public void RejectsAmbiguousFieldsAndAcceptsIntegralJsonNumbers() {
        using var duplicate = JsonDocument.Parse("""{"type":"panel-pin","pinned":true,"pinned":false}""");
        Assert.That(RendererMessage.Parse(duplicate.RootElement, false), Is.Null);
        using var integral = JsonDocument.Parse("""{"height":1.2e2,"type":"notice-card"}""");
        Assert.That(RendererMessage.Parse(integral.RootElement, true), Is.EqualTo(new RendererMessage.Card(120)));
        using var overflow = JsonDocument.Parse("""{"height":1e999,"type":"notice-card"}""");
        Assert.That(RendererMessage.Parse(overflow.RootElement, true), Is.Null);
    }

    [Test]
    public void RejectsWrongDirectionMissingOrMistypedFieldsAndInvalidHeights() {
        foreach (var message in new object[] {
            2, new { }, new { type = false }, new { type = "unknown" },
            new { type = "panel-state", pinned = true },
            new { type = "navigation-request", url = "/fans" },
            new { type = "notice", notice = (object?)null },
            new { type = "panel-pin" }, new { type = "panel-pin", pinned = 1 },
            new { type = "panel-hide", unpinnedOnly = "false" },
            new { type = "open-window" }, new { type = "open-window", url = "" },
            new { type = "notice-panel", url = (string?)null },
            new { type = "notice-panel", route = "/fans" },
            new { type = "notice-card", height = -1 },
            new { type = "notice-card", height = 0.5 },
            new { type = "notice-card", height = 2147483648L },
            new { type = "notice-card", height = "12" }
        }) {
            Assert.That(Accepts(message, false), Is.False, message.ToString());
            Assert.That(Accepts(message, true), Is.False, message.ToString());
        }
    }
}
