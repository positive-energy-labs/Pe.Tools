using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public class BridgeProjectHomeTests {
    [Test]
    public void A_saved_model_gets_one_decision_set_and_a_save_as_copy_gets_its_own_after_one_answer(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var folder = Directory.CreateDirectory(System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"pe-stamp-{Guid.NewGuid():N}")).FullName;
        try {
            (ProjectHomeGetData? Data, object? Error) Run(string key, JObject request) {
                Delegate method = key switch {
                    "project.home.set" => ProjectHomeOps.Set,
                    "project.home.answer" => ProjectHomeOps.Answer,
                    _ => ProjectHomeOps.Get
                };
                var run = MemberProof.Run(uiApplication, document, method, request, writes: ["projectHome"]);
                return (run.Response as ProjectHomeGetData, run.Error);
            }
            ProjectHomeGetData Ok(string key, JObject request) {
                var (data, error) = Run(key, request);
                Assert.That(error, Is.Null);
                return data!;
            }
            ProjectHomeGetData Get() => Ok("project.home.get", new JObject());
            ProjectHomeGetData Set(string path) => Ok("project.home.set", new JObject { ["path"] = path });

            Assert.That(Get(), Is.EqualTo(new ProjectHomeGetData("unbound", null, null, null, uiApplication.Application.Username)));
            Assert.That(Run("project.home.set", new JObject { ["path"] = "Projects/First" }).Error, Is.Not.Null, "an unsaved model has no location to stamp");

            document.SaveAs(System.IO.Path.Combine(folder, "Original.rvt"));
            var first = Set("Projects/First");
            Assert.That(first, Is.EqualTo(new ProjectHomeGetData("bound", "Projects/First", first.Set, null, uiApplication.Application.Username)));
            Assert.That(first.Set, Does.Match("^[0-9a-f]{32}$"));
            Assert.That(Set("Projects/Second"), Is.EqualTo(first with { Path = "Projects/Second" }), "changing the folder keeps the decision set");
            Assert.That(Run("project.home.answer", new JObject { ["answer"] = "copy" }).Error, Is.Not.Null, "there is no question while the model is where it was stamped");

            document.SaveAs(System.IO.Path.Combine(folder, "Copy.rvt"));
            var asked = Get();
            Assert.That(asked, Is.EqualTo(first with { Path = "Projects/Second", State = "moved-or-copy" }), "an unanswered question changes nothing");
            var copy = Ok("project.home.answer", new JObject { ["answer"] = "copy" });
            Assert.That(copy, Is.EqualTo(asked with { State = "bound", Set = copy.Set, From = first.Set }));
            Assert.That(copy.Set, Is.Not.EqualTo(first.Set));
            Assert.That(Get(), Is.EqualTo(copy));

            document.SaveAs(System.IO.Path.Combine(folder, "Renamed.rvt"));
            Assert.That(Ok("project.home.answer", new JObject { ["answer"] = "moved" }), Is.EqualTo(copy), "moved keeps the set and stops asking");
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            Directory.Delete(folder, true);
        }
    }
}
