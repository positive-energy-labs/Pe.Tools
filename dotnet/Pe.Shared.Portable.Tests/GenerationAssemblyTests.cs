using System.Reflection;
using System.Text.RegularExpressions;
using Pe.App;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class GenerationAssemblyTests {
    [TestCase("Pe.App", false)]
    [TestCase("Pe.App.Shell", false)]
    [TestCase("Pe.App.WebView", false)]
    [TestCase("PE.SHARED.RevitData", false)]
    [TestCase("Pe.Shared.HostContracts", false)]
    [TestCase("PeSdk.Runtime", false)]
    [TestCase("RevitAPI", false)]
    [TestCase("Pe.App.Generation", true)]
    [TestCase("Pe.Revit", true)]
    [TestCase("Pe.Revit.Mep", true)]
    [TestCase("Pe.Revit.Ducts", true)]
    [TestCase("Pe.Revit.Rooms", true)]
    [TestCase("Pe.Revit.Scripting", true)]
    [TestCase("Pe.Revit.DocumentData", true)]
    [TestCase("Pe.Revit.FamilyFoundry", true)]
    [TestCase("Pe.Revit.Partition", true)]
    [TestCase("Pe.Revit.Placement", true)]
    [TestCase("Pe.Revit.SettingsRuntime", true)]
    [TestCase("Pe.Revit.Space", true)]
    [TestCase("Pe.Revit.Takeoff", true)]
    [TestCase("Pe.Revit.WebView", true)]
    [TestCase("Pe.Space", true)]
    [TestCase("Pe.SharedModel", true)]
    [TestCase("pe.FutureDomain", true)]
    public void BuildAndShellAgreeOnTheGenerationBoundary(string name, bool collectible) {
        var pattern = typeof(GenerationAssemblyTests).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .Single(a => a.Key == "GenerationAssemblyPattern").Value!;
        Assert.That(Regex.IsMatch(name, pattern), Is.EqualTo(collectible), "generation output");
        Assert.That(GenerationAssemblies.IsCollectible(name), Is.EqualTo(collectible), "shell preloading");
    }
}
