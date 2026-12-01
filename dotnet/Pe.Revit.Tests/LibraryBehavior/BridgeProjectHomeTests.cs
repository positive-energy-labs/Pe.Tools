using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public class BridgeProjectHomeTests {
    [Test]
    public void Selecting_and_reassigning_a_project_home_changes_its_snapshot(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            AssertPointer(document, null);
            _ = OpRegistry.RegisterFromLoadedPeAssemblies();
            Assert.That(OpRegistry.TryGet("project.home.set", out var op), Is.True);
            ProjectHomeSetData Set(string path) {
                var run = OpRunner.RunAsync(op!, new JObject { ["path"] = path }.ToString(),
                    new ProjectDocument(document), CancellationToken.None).GetAwaiter().GetResult();
                Assert.That(run.Error, Is.Null);
                return (ProjectHomeSetData)run.Response!;
            }
            Assert.That(Set("Projects/First"), Is.EqualTo(new ProjectHomeSetData("Projects/First", true)));
            AssertPointer(document, "Projects/First");
            Assert.That(Set("Projects/Second"), Is.EqualTo(new ProjectHomeSetData("Projects/Second", true)));
            AssertPointer(document, "Projects/Second");
            Assert.That(Set("Projects/Second"), Is.EqualTo(new ProjectHomeSetData("Projects/Second", false)));
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }

    [Test]
    public void Family_snapshot_sends_null_project_home(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateFamilyDocument(uiApplication.Application, BuiltInCategory.OST_GenericModel, "Pointer fixture");
        try { AssertPointer(document, null); }
        finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }

    private static void AssertPointer(Document document, string? expected) {
        var json = JObject.FromObject(BridgeAgent.CaptureDocument(document, "test-open", false),
            Newtonsoft.Json.JsonSerializer.Create(new Newtonsoft.Json.JsonSerializerSettings {
                ContractResolver = new Newtonsoft.Json.Serialization.CamelCasePropertyNamesContractResolver(),
                NullValueHandling = Newtonsoft.Json.NullValueHandling.Ignore
            }));
        Assert.That(json.ContainsKey("projectHome"), Is.True, "Wire must carry projectHome, including an explicit null");
        Assert.That(json.Value<string>("projectHome"), Is.EqualTo(expected));
    }
}
