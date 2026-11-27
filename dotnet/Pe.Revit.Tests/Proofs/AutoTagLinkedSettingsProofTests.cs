using Pe.App.Services.AutoTag;
using Pe.Revit.Loader.Documents;
using Pe.Revit.SettingsRuntime.Modules.AutoTag;
using System.IO;
using System.Reflection;

namespace Pe.Revit.Tests;

/// <summary>beta.227 admits loaded links to the tracker; a link's AutoTag rules must never replace its host's.</summary>
public sealed class AutoTagLinkedSettingsProofTests {
    [Test]
    public void LinkedProjectSettingsNeverReplaceTheHostRules(UIApplication uiApplication) {
        var directory = Path.Combine(Path.GetTempPath(), "pe-autotag-link-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var sourcePath = Path.Combine(directory, "source.rvt");
        Document? host = null;
        // A private service: the app's singleton, if loaded, keeps its own tracker and updater.
        var writer = new AutoTagService();
        var service = new AutoTagService();
        try {
            var source = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            try {
                writer.SaveSettingsForDocument(source, Rules(BuiltInCategory.OST_DuctCurves));
                source.SaveAs(sourcePath);
            } finally { source.Close(false); }
            host = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            writer.SaveSettingsForDocument(host, Rules(BuiltInCategory.OST_PipeCurves));

            using var tracker = new DocumentTracker(uiApplication);
            service.Initialize(uiApplication.ActiveAddInId, tracker);
            Assert.That(service.GetStatus(host).IsInitialized, Is.True);
            Assert.That(Active(service), Is.EqualTo(new[] { BuiltInCategory.OST_PipeCurves }), "Open replay applies the host's rules.");

            using (var tx = new Transaction(host, "Link a project with other AutoTag rules")) {
                tx.Start();
                using var options = new RevitLinkOptions(false);
                using var path = ModelPathUtils.ConvertUserVisiblePathToModelPath(sourcePath);
                RevitLinkInstance.Create(host, RevitLinkType.Create(host, path, options).ElementId);
                tx.Commit();
            }
            Assert.That(tracker.Open.Any(tracked => tracked.IsLinked), Is.True,
                "The link must reach the tracker's Opened, or this proof cannot fail.");
            Assert.That(Active(service), Is.EqualTo(new[] { BuiltInCategory.OST_PipeCurves }),
                "The host's rules stay in force after a project with other rules is linked.");
        } finally {
            service.Shutdown();
            host?.Close(false);
            Directory.Delete(directory, true);
        }
    }

    private static AutoTagSettings Rules(BuiltInCategory category) =>
        new() { Enabled = true, Configurations = [new AutoTagConfiguration { BuiltInCategory = category, Enabled = true }] };

    // The defect lives in the one shared updater's settings, which nothing public exposes.
    private static BuiltInCategory[] Active(AutoTagService service) {
        var updater = typeof(AutoTagService).GetField("_updater", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(service)!;
        var settings = (AutoTagSettings?)typeof(AutoTagUpdater).GetField("_settings", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(updater);
        return settings?.Configurations.Select(config => config.BuiltInCategory).ToArray() ?? [];
    }
}
