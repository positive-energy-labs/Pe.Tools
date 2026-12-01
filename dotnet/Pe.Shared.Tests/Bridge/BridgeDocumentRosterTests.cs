using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;

namespace Pe.Shared.Tests.Bridge;

[TestFixture]
public sealed class BridgeDocumentRosterTests {
    [TestCase("open-a", "project:file:c:/a.rvt")]
    [TestCase(null, null)]
    [TestCase("unlisted", null)]
    public void Live_focus_selects_the_active_roster_row_even_when_the_sdk_cut_still_marks_the_previous_document(
        string? activeOpenId, string? expectedKey
    ) {
        LiveDocument[] documents = [Row("a", false), Row("b", true)];

        Assert.That(BridgeDocumentRoster.SelectActive(documents, activeOpenId)?.Key.Value, Is.EqualTo(expectedKey));
    }

    private static LiveDocument Row(string name, bool isActive) {
        var key = new DocumentKey($"project:file:c:/{name}.rvt");
        return new(key, new("session", $"open-{name}", 0), "project", "local", name,
            $"C:/{name}.rvt", null, "windowed", isActive, key, new(1, false), [], 0);
    }
}
