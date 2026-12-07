using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public class BridgeProjectHomeTests {
    [Test]
    public void Selecting_and_reassigning_a_project_home_changes_its_readback(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            _ = OpRegistry.RegisterFromLoadedPeAssemblies();
            Assert.That(OpRegistry.TryGet("project.home.get", out var getOp), Is.True);
            Assert.That(OpRegistry.TryGet("project.home.set", out var setOp), Is.True);
            string? Get() {
                var run = OpRunner.RunAsync(getOp!, "{}", new ProjectDocument(document), CancellationToken.None)
                    .GetAwaiter().GetResult();
                Assert.That(run.Error, Is.Null);
                return ((ProjectHomeGetData)run.Response!).Path;
            }
            ProjectHomeSetData Set(string path) {
                var run = OpRunner.RunAsync(setOp!, new JObject { ["path"] = path }.ToString(),
                    new ProjectDocument(document), CancellationToken.None).GetAwaiter().GetResult();
                Assert.That(run.Error, Is.Null);
                return (ProjectHomeSetData)run.Response!;
            }
            Assert.That(Get(), Is.Null);
            Assert.That(Set("Projects/First"), Is.EqualTo(new ProjectHomeSetData("Projects/First", true)));
            Assert.That(Get(), Is.EqualTo("Projects/First"));
            Assert.That(Set("Projects/Second"), Is.EqualTo(new ProjectHomeSetData("Projects/Second", true)));
            Assert.That(Get(), Is.EqualTo("Projects/Second"));
            Assert.That(Set("Projects/Second"), Is.EqualTo(new ProjectHomeSetData("Projects/Second", false)));
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }
}
