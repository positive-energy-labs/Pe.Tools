using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.References;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class ScriptProjectGeneratorSpaceRefTests {
    [Test]
    public void GeneratedRuntimeReferencesAndMachinePropsIncludePeSpace() {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"pe-script-space-ref-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try {
            var runtimeAssembly = Path.Combine(tempRoot, "Pe.Revit.Scripting.dll");
            var spaceAssembly = Path.Combine(tempRoot, "Pe.Space.dll");
            var revitDataAssembly = Path.Combine(tempRoot, "Pe.Shared.RevitData.dll");
            string[] domains = ["Pe.Revit.Mep", "Pe.Revit.Ducts", "Pe.Revit.Rooms"];
            foreach (var domain in domains) File.WriteAllBytes(Path.Combine(tempRoot, domain + ".dll"), []);
            File.WriteAllBytes(runtimeAssembly, []);
            File.WriteAllBytes(spaceAssembly, []);
            File.WriteAllBytes(revitDataAssembly, []);

            var generator = new ScriptProjectGenerator(new CsProjReader());
            var projectXml = generator.GenerateProjectContent(
                existingProjectContent: null,
                workspaceRoot: tempRoot,
                revitVersion: "2025",
                targetFramework: "net8.0-windows",
                runtimeAssemblyPath: runtimeAssembly);
            var machinePropsXml = generator.GenerateMachineProps("net8.0-windows", runtimeAssembly);

            foreach (var xml in new[] { projectXml, machinePropsXml }) {
                foreach (var domain in domains) {
                    Assert.That(xml, Does.Contain($"<Reference Include=\"{domain}\">"));
                    Assert.That(xml, Does.Contain($"<Using Include=\"{domain}\" />"));
                }
                Assert.That(xml, Does.Contain("<Reference Include=\"Pe.Space\">"));
                Assert.That(xml, Does.Contain("<Private>false</Private>"));
                Assert.That(xml, Does.Contain("<Using Include=\"Pe.Space\" />"));
            }

            var customSpacePath = Path.Combine(tempRoot, "custom", "Pe.Space.dll");
            var customProject = $"""
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <Reference Include="Pe.Space">
                      <HintPath>{customSpacePath}</HintPath>
                    </Reference>
                  </ItemGroup>
                </Project>
                """;
            var merged = generator.GenerateProjectContent(customProject, tempRoot, "2025", "net8.0-windows", runtimeAssembly);
            Assert.That(merged, Does.Contain($"<HintPath>{customSpacePath}</HintPath>"));
            Assert.That(merged.Split("<Reference Include=\"Pe.Space\">").Length - 1, Is.EqualTo(1));
        } finally {
            Directory.Delete(tempRoot, recursive: true);
        }
    }
}
