using Microsoft.CodeAnalysis;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.Context;
using Pe.Revit.Scripting.Execution;
using Pe.Revit.Scripting.References;
using Pe.Revit.Scripting.Storage;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Product;
using Pe.Shared.Scripting.Execution;

namespace Pe.Revit.Tests;

file static class UserPods {
    public static string Root(string workspaceKey) => ScriptingWorkspaceLocations.ResolveWorkspaceRoot(workspaceKey);
    public static string ProjectFile(string workspaceKey) => Path.Combine(Root(workspaceKey), RevitScriptingStorageLocations.ProjectFileName);
    public static string PodManifest(string workspaceKey) => Path.Combine(Root(workspaceKey), RevitScriptingStorageLocations.PodManifestFileName);
    public static string SourceDirectory(string workspaceKey) => Path.Combine(Root(workspaceKey), RevitScriptingStorageLocations.SourceDirectoryName);
    public static string SampleScript(string workspaceKey) => Path.Combine(SourceDirectory(workspaceKey), RevitScriptingStorageLocations.SampleFileName);
}

[TestFixture]
public sealed class RevitScriptingPortTests {
    [Test]
    public void A_failed_script_test_closes_only_its_project(UIApplication uiApplication) {
        var before = uiApplication.Application.Documents.Cast<Document>().ToList();
        var active = uiApplication.ActiveUIDocument?.Document;
        Assert.Throws<InvalidOperationException>(() => {
            using var fixture = new ScriptProject(uiApplication);
            throw new InvalidOperationException("fixture failure");
        });
        Assert.That(uiApplication.Application.Documents.Cast<Document>(), Is.EquivalentTo(before));
        Assert.That(uiApplication.ActiveUIDocument?.Document, Is.EqualTo(active));
    }

    [Test]
    public void Script_failures_identify_live_signatures_and_the_throwing_statement(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var document = fixture.Document;
        var service = CreateExecutionService(uiApplication);
        string Failure(string source) {
            var run = service.ExecuteUnderEnvelope(document, new(Source: source), Guid.NewGuid().ToString("N"));
            var message = ScriptFailureText.Of(run.Data);
            TestContext.WriteLine(message);
            return message;
        }

        var member = Failure("MEPSystem system = null; WriteLine(system?.SystemType);");
        var name = Failure("return new { View = Doc.ActiveView.Name };");
        var argument = Failure("var roof = doc.ActiveView; var roofTemplate = (View)doc.GetElement(roof.CreateViewTemplate());");
        var returned = service.ExecuteUnderEnvelope(document, new(Source: "var sb = new StringBuilder(); return sb.ToString();"), Guid.NewGuid().ToString("N"));
        var answer = Failure("public sealed class ContainerReturn : PeScriptContainer { public override void Execute() { var sb = new StringBuilder(); return sb.ToString(); } }");
        var missing = Failure("Result(typeof(CultureInfo));");
        var runtime = Failure("var collector = new FilteredElementCollector(doc);\ncollector.OfClass(typeof(Autodesk.Revit.DB.Mechanical.Space));");
        var thrown = Assert.Throws<Autodesk.Revit.Exceptions.ArgumentException>(() =>
            new FilteredElementCollector(document).OfClass(typeof(Autodesk.Revit.DB.Mechanical.Space)))!;
        var report = string.Join("\n", member, name, argument, answer, missing, runtime);
        Assert.Multiple(() => {
            foreach (var subtype in new[] { typeof(Autodesk.Revit.DB.Mechanical.MechanicalSystem), typeof(Autodesk.Revit.DB.Plumbing.PipingSystem) }) {
                var property = subtype.GetProperty("SystemType")!;
                Assert.That(member, Does.Contain($"{property.PropertyType.Name} {subtype.Name}.{property.Name}"), report);
            }
            Assert.That(name, Does.Contain("PeScriptContainer.doc"));
            foreach (var method in typeof(Document).GetMethods().Where(m => m.Name == nameof(Document.GetElement))) {
                var parameter = method.GetParameters().Single().ParameterType;
                Assert.That(argument, Does.Contain($"Document.GetElement({(parameter == typeof(string) ? "string" : parameter.Name)} "));
            }
            Assert.That(returned.Data.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), DiagnosticWords(returned.Data));
            Assert.That(returned.Data.Data, Is.EqualTo(string.Empty));
            Assert.That(answer, Does.Contain("PeScriptContainer.Result("));
            Assert.That(missing, Does.Contain($"using {typeof(System.Globalization.CultureInfo).Namespace};"));
            Assert.That(runtime, Does.Contain($"InlineSnippet.cs(2): {thrown.GetType().FullName}: {thrown.Message}"));
        });
    }

    [Test]
    public void Captured_pod_script_writes_readable_output_and_a_matching_receipt(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var document = fixture.Document;
        var workspaceKey = "pod-output-proof-" + Guid.NewGuid().ToString("N");
        var root = UserPods.Root(workspaceKey);
        var runs = Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, workspaceKey);
        Directory.CreateDirectory(UserPods.SourceDirectory(workspaceKey));
        File.WriteAllText(Path.Combine(UserPods.SourceDirectory(workspaceKey), "Main.cs"),
            """using Pe.Revit.Scripting.Context; public sealed class Main : PeScriptContainer { public override void Execute() { Artifacts.WriteJson("result.json", new { check = "pod-output" }); } }""");
        WritePodManifest(workspaceKey, "src/Main.cs");
        try {
            var result = CreateExecutionService(uiApplication).Execute(document,
                new ExecuteRevitScriptRequest(SourcePath: "src/Main.cs", WorkspaceKey: workspaceKey,
                    PodDirectory: UserPods.Root(workspaceKey), SourceBundle: CapturedBundle(workspaceKey)), workspaceKey);
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), string.Join("; ", result.Diagnostics.Select(d => d.Message)));
            var output = result.Artifacts!.Single(artifact => artifact.Name == "result.json");
            var receipt = result.Artifacts!.Single(artifact => artifact.Name == "receipt.json");
            Assert.That(File.ReadAllText(output.FullPath), Does.Contain("pod-output"));
            Assert.That(Path.GetDirectoryName(output.FullPath), Is.EqualTo(Path.GetDirectoryName(receipt.FullPath)));
            Assert.That(Path.GetDirectoryName(Path.GetDirectoryName(receipt.FullPath)), Is.EqualTo(runs));
            Assert.That(Directory.Exists(Path.Combine(root, "output")), Is.False);
            var source = Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(Path.Combine(Path.GetDirectoryName(receipt.FullPath)!, "input.json")))["source"]!;
            Assert.That((string?)source["path"], Is.EqualTo("src/Main.cs"));
            Assert.That((string?)source["sha256"], Is.EqualTo(result.Attribution!.MemberSha256).And.Not.Empty);
            Assert.That(File.ReadAllText(receipt.FullPath), Does.Contain(workspaceKey).And.Contain("src/Main.cs").And.Contain("scripting.execute"));
        } finally {
            if (Directory.Exists(root)) Directory.Delete(root, true);
            if (Directory.Exists(runs)) Directory.Delete(runs, true);
        }
    }

    [Test]
    public void Statement_body_entrypoint_beside_a_page_reads_its_input_and_a_file_its_pod_carries(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var document = fixture.Document;
        var workspaceKey = "pod-door-proof-" + Guid.NewGuid().ToString("N");
        var home = Path.Combine(Path.GetTempPath(), "pe-door-home-" + Guid.NewGuid().ToString("N"));
        var root = Path.Combine(home, "Pods", workspaceKey);
        var runs = Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, workspaceKey);
        var outside = Path.Combine(Path.GetDirectoryName(root)!, workspaceKey + "-outside.txt");
        ScriptPodSourceBundle Captured() => new(Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories)
            .Select(path => new ScriptPodSourceFile(BclCompat.GetRelativePath(root, path).Replace('\\', '/'), Convert.ToBase64String(File.ReadAllBytes(path)))).ToList());
        var service = CreateExecutionService(uiApplication);
        var checks = Path.Combine(root, "pages", "tour", "checks");
        Directory.CreateDirectory(checks);
        Directory.CreateDirectory(Path.Combine(root, "assets"));
        Directory.CreateDirectory(Path.Combine(root, "lib"));
        File.WriteAllText(outside, "not the pod's");
        File.WriteAllText(Path.Combine(root, "assets", "note.txt"), "carried by the pod");
        File.WriteAllText(Path.Combine(root, "lib", "Tally.cs"), "public static class Tally { public static int Twice(int n) => n * 2; }");
        File.WriteAllText(Path.Combine(checks, "census.csx"),
            """
            using System.Globalization;
            var level = Arg<string>("level");
            var count = Arg<int>("count", 3);
            Result(new { level, twice = Tally.Twice(count).ToString(CultureInfo.InvariantCulture), note = File.ReadAllText(PodFile("assets/note.txt")), title = doc.Title });
            """);
        File.WriteAllText(Path.Combine(checks, "strict.csx"), """Result(Arg<int>("count"));""");
        File.WriteAllText(Path.Combine(checks, "escape.csx"), $$"""Result(File.ReadAllText(PodFile("../{{workspaceKey}}-outside.txt")));""");
        File.WriteAllText(Path.Combine(checks, "owns.csx"), """using (var own = new Transaction(doc, "Door proof")) { own.Start(); own.RollBack(); } Result("owned");""");
        File.WriteAllText(Path.Combine(root, "pod.json"),
            $$"""
            { "schemaVersion": 2, "id": "{{workspaceKey}}", "name": "Door proof", "version": "1.0.0", "entrypoints": [
              { "sourcePath": "pages/tour/checks/census.csx" },
              { "sourcePath": "pages/tour/checks/strict.csx" },
              { "sourcePath": "pages/tour/checks/escape.csx" },
              { "sourcePath": "pages/tour/checks/owns.csx" }
            ] }
            """);
        var snapshot = Captured();
        File.WriteAllText(Path.Combine(root, "lib", "Tally.cs"), "#error stale capture");
        File.Delete(Path.Combine(checks, "census.csx"));
        var runIndex = 0;
        ExecuteRevitScriptData Run(string? path, Newtonsoft.Json.Linq.JObject? input,
            string? inline = null) =>
            service.Execute(document, inline is null
                ? new ExecuteRevitScriptRequest(SourcePath: path, WorkspaceKey: workspaceKey, SourceBundle: snapshot, PodDirectory: root, Input: input)
                : new ExecuteRevitScriptRequest(ScriptContent: inline, Input: input), $"{workspaceKey}-{runIndex++}");
        static string Words(ExecuteRevitScriptData result) => string.Join("; ", result.Diagnostics
            .Where(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error).Select(diagnostic => diagnostic.Message));
        try {
            var read = Run("pages/tour/checks/census.csx", new() { ["level"] = "L2" });
            Assert.That(read.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(read));
            var data = Newtonsoft.Json.Linq.JToken.FromObject(read.Data!);
            Assert.Multiple(() => {
                Assert.That(data.Value<string>("level"), Is.EqualTo("L2"));
                Assert.That(data.Value<string>("twice"), Is.EqualTo("6"));
                Assert.That(data.Value<string>("note"), Is.EqualTo("carried by the pod"));
                Assert.That(data.Value<string>("title"), Is.EqualTo(document.Title));
                Assert.That(read.Attribution!.MemberPath, Is.EqualTo("pages/tour/checks/census.csx"));
            });

            var missing = Run("pages/tour/checks/strict.csx", null);
            Assert.That(missing.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
            Assert.That(Words(missing), Does.Contain("This script needs the argument 'count' (Int32)"));
            var illTyped = Run("pages/tour/checks/strict.csx", new() { ["count"] = "many" });
            Assert.That(illTyped.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
            Assert.That(Words(illTyped), Does.Contain("The argument 'count' must be a Int32; the input has \"many\""));

            var escape = Run("pages/tour/checks/escape.csx", null);
            Assert.That(escape.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed), Words(escape));
            Assert.That(escape.Data, Is.Null);

            var owned = Run("pages/tour/checks/owns.csx", null);
            Assert.That(owned.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(owned));

            var oversized = Run("pages/tour/checks/census.csx", new() { ["level"] = new string('a', ScriptInputBounds.MaxInputBytes) });
            Assert.That(oversized.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
            Assert.That(Words(oversized), Does.Contain("Script input may not exceed 256 KiB."));

            var inline = Run(null, new() { ["level"] = "L3" }, inline: """Result(Arg<string>("level"));""");
            Assert.That(inline.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(inline));
            Assert.That(Newtonsoft.Json.Linq.JToken.FromObject(inline.Data!).ToString(), Is.EqualTo("L3"));
            var podless = Run(null, null, inline: """Result(PodFile("assets/note.txt"));""");
            Assert.That(podless.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
            Assert.That(Words(podless), Does.Contain("this script runs outside a Pod"));
        } finally {
            if (Directory.Exists(home)) Directory.Delete(home, true);
            if (Directory.Exists(runs)) Directory.Delete(runs, true);
        }
    }

    [Test]
    public void Project_generation_preserves_user_references_and_packages() {
        var runtimeAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var generator = CreateProjectGenerator();
        var existingProject = """
                              <Project Sdk="Microsoft.NET.Sdk">
                                <ItemGroup>
                                  <Reference Include="MyLib">
                                    <HintPath>C:\temp\my-lib.dll</HintPath>
                                  </Reference>
                                  <Reference Include="Pe.Revit.Scripting">
                                    <HintPath>C:\temp\my-scripting-build.dll</HintPath>
                                  </Reference>
                                </ItemGroup>
                                <ItemGroup>
                                  <PackageReference Include="Example.Package" Version="1.2.3" />
                                  <PackageReference Include="Nice3point.Revit.Api.RevitAPI" Version="2025.*" />
                                </ItemGroup>
                              </Project>
                              """;

        var generated = generator.GenerateProjectContent(
            existingProject,
            Path.GetTempPath(),
            "2025",
            "net8.0-windows",
            runtimeAssemblyPath
        );

        Assert.That(generated, Does.Contain("<HintPath>C:\\temp\\my-lib.dll</HintPath>"));
        Assert.That(generated, Does.Contain("""<PackageReference Include="Example.Package" Version="1.2.3" />"""));
        Assert.That(generated, Does.Contain("<HintPath>C:\\temp\\my-scripting-build.dll</HintPath>"));
        Assert.That(generated, Does.Not.Contain($"<HintPath>{runtimeAssemblyPath}</HintPath>"));
    }

    [Test]
    public void Generated_project_contains_required_properties() {
        var runtimeAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var generator = CreateProjectGenerator();

        var generated = generator.GenerateProjectContent(
            null,
            Path.GetTempPath(),
            "2025",
            "net8.0-windows",
            runtimeAssemblyPath
        );

        Assert.That(generated, Does.Contain("<EnableDefaultCompileItems>false</EnableDefaultCompileItems>"));
        Assert.That(generated, Does.Contain("""<Compile Include="src/**/*.cs" />"""));
        Assert.That(generated, Does.Contain("<OutputType>Library</OutputType>"));
        Assert.That(generated, Does.Contain("<ProduceReferenceAssembly>false</ProduceReferenceAssembly>"));
    }

    [Test]
    public void Generated_project_reinjects_current_revit_year_packages() {
        var runtimeAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var generator = CreateProjectGenerator();
        var existingProject = """
                              <Project Sdk="Microsoft.NET.Sdk">
                                <ItemGroup>
                                  <PackageReference Include="Nice3point.Revit.Api.RevitAPI" Version="2024.*" />
                                  <PackageReference Include="Nice3point.Revit.Api.RevitAPIUI" Version="2024.*" />
                                  <PackageReference Include="Example.Package" Version="1.2.3" />
                                </ItemGroup>
                              </Project>
                              """;

        var generated = generator.GenerateProjectContent(
            existingProject,
            Path.GetTempPath(),
            "2026",
            "net8.0-windows",
            runtimeAssemblyPath
        );

        Assert.That(generated,
            Does.Contain("""<PackageReference Include="Nice3point.Revit.Api.RevitAPI" Version="2026.*" />"""));
        Assert.That(generated,
            Does.Contain("""<PackageReference Include="Nice3point.Revit.Api.RevitAPIUI" Version="2026.*" />"""));
        Assert.That(generated, Does.Not.Contain("Version=\"2024.*\""));
        Assert.That(generated, Does.Contain("""<PackageReference Include="Example.Package" Version="1.2.3" />"""));
    }

    [Test]
    public void Generated_project_includes_runtime_support_references_without_host_client_using() {
        var runtimeAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var generator = CreateProjectGenerator();

        var generated = generator.GenerateProjectContent(
            null,
            Path.GetTempPath(),
            "2025",
            "net8.0-windows",
            runtimeAssemblyPath
        );

        Assert.That(generated, Does.Contain("""<Reference Include="Newtonsoft.Json">"""));
        Assert.That(generated, Does.Contain("""<Reference Include="Pe.Shared.HostContracts">"""));
        Assert.That(generated, Does.Contain("""<Reference Include="Pe.Shared.Product">"""));
        Assert.That(generated, Does.Not.Contain("""<Using Include="Pe.Shared.HostContracts" />"""));
    }

    [Test]
    public void Shared_scripting_workspace_locations_use_product_user_content_root() {
        var basePath = ScriptingWorkspaceLocations.GetDefaultBasePath();
        var workspaceRoot = ScriptingWorkspaceLocations.ResolveWorkspaceRoot("default");

        var pods = Path.Combine(ProductPathing.UserRoot(), "Pods");
        Assert.That(basePath, Is.EqualTo(pods).IgnoreCase);
        Assert.That(workspaceRoot, Is.EqualTo(Path.Combine(pods, "default")).IgnoreCase);
    }

    [Test]
    public void A_new_pod_goes_to_the_user_home_and_inline_traces_to_machine_state() {
        Assert.That(RevitScriptingStorageLocations.ResolveNewPodFolder("default"), Is.EqualTo(ScriptingWorkspaceLocations.ResolveWorkspaceRoot("default")));
        Assert.That(
            RevitScriptingStorageLocations.ResolveInlineTraceDirectory().EndsWith(Path.Combine("state", "Runs", "_inline"), StringComparison.OrdinalIgnoreCase),
            Is.True
        );
    }

    [Test]
    public void Inline_execution_ignores_workspace_project_file(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var workspaceKey = $"test-inline-project-override-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        Directory.CreateDirectory(workspaceRoot);

        try {
            File.WriteAllText(
                UserPods.ProjectFile(workspaceKey),
                """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <Reference Include="Missing.Local">
                      <HintPath>C:\definitely-missing\Missing.Local.dll</HintPath>
                    </Reference>
                  </ItemGroup>
                </Project>
                """
            );

            var service = CreateExecutionService(uiApplication);
            var result = service.Execute(fixture.Document,
                new ExecuteRevitScriptRequest(
                    ScriptContent: """
                    public sealed class InlineOverrideScript : PeScriptContainer
                    {
                        public override void Execute()
                        {
                            WriteLine("override project content used");
                        }
                    }
                    """,
                    WorkspaceKey: workspaceKey
                ),
                "test-inline-project-override"
            );

            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
            Assert.That(result.Output, Does.Contain("override project content used"));
            Assert.That(result.Diagnostics.Any(diagnostic =>
                diagnostic.Message.Contains("Missing.Local.dll", StringComparison.OrdinalIgnoreCase)), Is.False);
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Assembly_loader_does_not_add_unreferenced_sibling_dlls_to_metadata_references() {
        var tempDirectory = Path.Combine(Path.GetTempPath(), $"pe-script-assembly-scope-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDirectory);

        try {
            var primaryPath = Path.Combine(tempDirectory, "Primary.dll");
            var siblingPath = Path.Combine(tempDirectory, "Sibling.dll");
            File.Copy(typeof(PeScriptContainer).Assembly.Location, primaryPath);
            File.Copy(typeof(PeScriptContainer).Assembly.Location, siblingPath);

            var diagnostics = new List<ScriptDiagnostic>();
            var loader = new ScriptAssemblyLoadService();
            var scope = loader.CreateScope(
                [primaryPath],
                [primaryPath],
                typeof(PeScriptContainer).Assembly.Location,
                diagnostics
            );

            try {
                var references = (System.Collections.IEnumerable)scope.GetType().GetProperty("MetadataReferences")!.GetValue(scope)!;
                var paths = references.Cast<object>()
                    .Select(reference => reference.GetType().GetProperty("FilePath")?.GetValue(reference) as string)
                    .Where(path => path is not null).ToList();
                Assert.That(paths, Has.Some.EqualTo(primaryPath).IgnoreCase);
                Assert.That(paths, Has.None.EqualTo(siblingPath).IgnoreCase);
            } finally {
                scope.ResolverScope.Dispose();
            }
        } finally {
            DeleteWorkspace(tempDirectory);
        }
    }

    [Test]
    public void Assembly_loader_says_nothing_about_an_assembly_it_reuses() {
        var primaryPath = typeof(PeScriptContainer).Assembly.Location;
        var diagnostics = new List<ScriptDiagnostic>();
        var loader = new ScriptAssemblyLoadService();
        var scope = loader.CreateScope(
            [primaryPath],
            [primaryPath],
            primaryPath,
            diagnostics
        );

        try {
            Assert.That(diagnostics, Is.Empty);
        } finally {
            scope.ResolverScope.Dispose();
        }
    }

    [Test]
    public void No_container_type_is_rejected_with_authoring_hint(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(
            """
            public sealed class NotAContainer
            {
                private static readonly System.Type ContainerType = typeof(PeScriptContainer);
            }
            """
        ), "test-no-container");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Stage == "instantiate"), Is.True);
        Assert.That(result.Diagnostics.Any(diagnostic =>
            diagnostic.Stage == "authoring"
            && diagnostic.Message.Contains("public override void Execute()", StringComparison.Ordinal)
            && diagnostic.Message.Contains("WriteLine", StringComparison.Ordinal)), Is.True);
    }

    [Test]
    public void Inline_comment_containing_container_name_still_wraps_as_execute_body(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(
            """
            // PeScriptContainer appears in a comment, not as a container declaration.
            WriteLine("wrapped");
            """
        ), "test-inline-comment-container-name");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(result.ContainerTypeName, Does.Contain("InlineScript"));
        Assert.That(result.Output, Does.Contain("wrapped"));
    }

    [Test]
    public void Inline_string_containing_container_name_still_wraps_as_execute_body(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(
            """
            var text = "PeScriptContainer";
            WriteLine(text);
            """
        ), "test-inline-string-container-name");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(result.ContainerTypeName, Does.Contain("InlineScript"));
        Assert.That(result.Output, Does.Contain("PeScriptContainer"));
    }

    [Test]
    public void Malformed_full_inline_container_is_not_double_wrapped(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(
            """
            public sealed class BrokenScript : PeScriptContainer
            {
                public override void Execute()
                {
                    WriteLine("broken");
            """
        ), "test-malformed-inline-container");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.CompilationFailed));
        Assert.That(result.Diagnostics.Any(diagnostic =>
            diagnostic.Stage == "compile" && diagnostic.Severity == ScriptDiagnosticSeverity.Error), Is.True);
        Assert.That(result.Diagnostics.Select(diagnostic => diagnostic.Message), Has.None.Contain("InlineScript"));
    }

    [Test]
    public void Multiple_container_types_are_rejected(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(
            """
            public sealed class ScriptA : PeScriptContainer
            {
                public override void Execute()
                {
                }
            }

            public sealed class ScriptB : PeScriptContainer
            {
                public override void Execute()
                {
                }
            }
            """
        ), "test-multiple-container");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(
            result.Diagnostics.Any(diagnostic =>
                diagnostic.Message.Contains("Multiple PeScriptContainer", StringComparison.Ordinal)), Is.True);
    }

    [Test]
    public void Compilation_errors_are_returned_with_authoring_hint(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(
            """
            public sealed class BrokenScript : PeScriptContainer
            {
                public override string Execute()
                {
                    return "wrong shape";
                }
            }
            """
        ), "test-compilation-error");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.CompilationFailed));
        Assert.That(result.Diagnostics.Any(diagnostic =>
            diagnostic.Stage == "compile" && diagnostic.Severity == ScriptDiagnosticSeverity.Error), Is.True);
        Assert.That(result.Diagnostics.Any(diagnostic =>
            diagnostic.Stage == "authoring"
            && diagnostic.Message.Contains("Execute-body statements", StringComparison.Ordinal)
            && diagnostic.Message.Contains("Execute() returns void", StringComparison.Ordinal)), Is.True);
    }

    [Test]
    public void Transact_commit_error_rolls_back_without_changing_the_model(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var document = fixture.Document;
        int WallCount() => new FilteredElementCollector(document).OfClass(typeof(Wall)).GetElementCount();
        var before = WallCount();

        var result = CreateExecutionService(uiApplication).Execute(document, new ExecuteRevitScriptRequest(
            """
            Transact("Reject errors", () => {
            var level = new FilteredElementCollector(doc!).OfClass(typeof(Level)).FirstElementId();
            var wall = Wall.Create(doc!, Line.CreateBound(XYZ.Zero, new XYZ(10, 0, 0)), level, false);
            var error = Autodesk.Revit.ApplicationServices.Application.GetFailureDefinitionRegistry().ListAllFailureDefinitions()
                .First(definition => definition.GetSeverity() == FailureSeverity.Error
                    && definition.IsResolutionApplicable(FailureResolutionType.DeleteElements));
            var message = new FailureMessage(error.GetId());
            message.SetFailingElement(wall.Id);
            message.AddResolution(FailureResolutionType.DeleteElements, DeleteElements.Create(doc!, wall.Id));
            _ = doc!.PostFailure(message);
            });
            """
        ), "test-write-transaction-commit-error");

        var detail = string.Join("; ", result.Diagnostics.Select(d => d.Message));
        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed), detail);
        Assert.That(result.Diagnostics.Any(d => d.Stage == "transaction" && d.Message.StartsWith("Rejected error:", StringComparison.Ordinal)), Is.True, detail);
        Assert.That(WallCount(), Is.EqualTo(before));
    }

    [Test]
    public void Executes_script_and_library_owned_transactions(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var service = CreateExecutionService(uiApplication);

        var ownedTransaction = service.Execute(fixture.Document, new ExecuteRevitScriptRequest(
            """
            using var transaction = new Transaction(doc!, "Script owned");
            WriteLine(transaction.Start().ToString());
            WriteLine(transaction.RollBack().ToString());
            """
        ), "test-no-transaction-script-owned");

        Assert.That(ownedTransaction.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(ownedTransaction.Output, Does.Contain("Started"));
        Assert.That(ownedTransaction.Output, Does.Contain("RolledBack"));

        var familyFoundryBuild = service.Execute(fixture.Document, new ExecuteRevitScriptRequest(
            """
            var model = new Pe.Shared.RevitData.Families.FamilyModel
            {
                Family = new Pe.Shared.RevitData.Families.FamilyModelHeader
                {
                    Name = "Script FF Build",
                    Category = Pe.Shared.RevitData.Families.FamilyCategory.GenericModels,
                    Template = "Generic Model",
                    Placement = Pe.Shared.RevitData.Families.FamilyModelPlacement.OneLevelBased
                }
            };
            var built = Pe.Revit.FamilyFoundry.Apply.FamilyModelBuild.Build(app.Application, model);
            try { WriteLine("ff-build-complete"); }
            finally { _ = built.Document.Close(false); }
            """
        ), "test-no-transaction-family-foundry-build");

        Assert.That(familyFoundryBuild.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(familyFoundryBuild.Output, Does.Contain("ff-build-complete"));
    }

    [Test]
    public void Collection_without_a_transaction(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(
            """
            public sealed class CollectorScript : PeScriptContainer
            {
                public override void Execute()
                {
                    if (doc == null)
                    {
                        WriteLine("No active document.");
                        return;
                    }

                    var count = new FilteredElementCollector(doc)
                        .WhereElementIsNotElementType()
                        .Take(3)
                        .Count();
                    WriteLine($"Collected {count} element(s).");
                }
            }
            """
        ), "test-readonly-harmless-collection");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(result.Changes!.Transactions, Is.Empty);
    }

    [Test]
    public void Preview_mutations_are_rolled_back(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var document = fixture.Document;
        var before = document.ProjectInformation.Name;
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(fixture.Document, new ExecuteRevitScriptRequest(
            """Transact("Preview", () => doc!.ProjectInformation.Name = "__pe_readonly_rollback__"); WriteLine(doc.ProjectInformation.Name);""",
            Rollback: true
        ), "test-readonly-rollback");

        var after = document.ProjectInformation.Name;
        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(result.Output, Does.Contain("__pe_readonly_rollback__"));
        Assert.That(after, Is.EqualTo(before));
        Assert.That(result.Changes!.Kept, Is.False);
    }

    [Test]
    public void Preview_rejects_an_existing_transaction(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var document = fixture.Document;
        var service = CreateExecutionService(uiApplication);
        using var transaction = new Transaction(document, "Block scripting rollback guard");
        _ = transaction.Start();

        var result = service.Execute(fixture.Document, new ExecuteRevitScriptRequest(
            "WriteLine(\"must not run\");", Rollback: true
        ), "test-readonly-guard-unavailable");

        _ = transaction.RollBack();
        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(result.Output, Does.Not.Contain("must not run"));
        Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Stage == "normalize"), Is.True);
    }

    [Test]
    public void Script_output_is_bounded(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(fixture.Document, new ExecuteRevitScriptRequest(
            "WriteLine(new string('x', 300_000));"
        ), "test-output-limit");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(result.Output.Length, Is.LessThan(300_000));
        Assert.That(result.Output, Does.Contain("output truncated"));
    }

    [Test]
    public void Oversized_inline_source_is_rejected_before_compilation(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);
        var source = "WriteLine(\"x\"); //" + new string('x', 256 * 1024);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, new ExecuteRevitScriptRequest(source), "test-source-limit");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(result.Diagnostics.Select(diagnostic => diagnostic.Message), Has.Some.Contain("256 KiB"));
    }

    [Test]
    public void Large_structured_result_reaches_the_run_layer_intact(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(fixture.Document, new ExecuteRevitScriptRequest(
            "Result(new string('x', 1024 * 1024 + 1));"
        ), "test-large-result");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), DiagnosticWords(result));
        Assert.That(result.Data?.ToString(), Is.EqualTo(new string('x', 1024 * 1024 + 1)));
    }

    [Test]
    public void Oversized_artifact_is_rejected_before_writing(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(fixture.Document, new ExecuteRevitScriptRequest(
            "Artifacts.WriteText(\"too-large.txt\", new string('x', 10 * 1024 * 1024 + 1));"
        ), "test-artifact-limit");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
        Assert.That(result.Diagnostics.Select(diagnostic => diagnostic.Message), Has.Some.Contain("10 MiB"));
    }

    [Test]
    public void Inline_snippet_execution_persists_trace_files_without_mutating_workspace_source(UIApplication uiApplication) {
        var workspaceKey = $"test-inline-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        try {
            var service = CreateExecutionService(uiApplication);
            var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    ScriptContent: """
                    public sealed class InlineScript : PeScriptContainer
                    {
                        public override void Execute()
                        {
                            WriteLine("inline script ran");
                        }
                    }
                    """,
                    WorkspaceKey: workspaceKey,
                    SourceName: "SmokeInline.cs"
                ),
                "test-inline-success"
            );

            var inlineTraceDirectory = RevitScriptingStorageLocations.ResolveInlineTraceDirectory();
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
            Assert.That(result.Output, Does.Contain("inline script ran"));
            Assert.That(Directory.Exists(inlineTraceDirectory), Is.True);
            Assert.That(Directory.Exists(Path.Combine(workspaceRoot, "src")), Is.False);
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Inline_body_snippet_allows_leading_using_directives(UIApplication uiApplication) {
        var workspaceKey = $"test-inline-using-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        try {
            var service = CreateExecutionService(uiApplication);
            var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    ScriptContent: """
                    using System.Globalization;

                    WriteLine(CultureInfo.InvariantCulture.Name);
                    """,
                    WorkspaceKey: workspaceKey,
                    SourceName: "UsingInline.cs"
                ),
                "test-inline-using"
            );

            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
            Assert.That(result.Output, Does.Contain(System.Globalization.CultureInfo.InvariantCulture.Name));
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Compile_failure_guides_document_context_name(UIApplication uiApplication) {
        var workspaceKey = $"test-document-hint-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        try {
            var service = CreateExecutionService(uiApplication);
            var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    ScriptContent: """
                    public sealed class DocumentHintScript : PeScriptContainer
                    {
                        public override void Execute()
                        {
                            var active = Document;
                            WriteLine(active?.Title ?? "No active document.");
                        }
                    }
                    """,
                    WorkspaceKey: workspaceKey,
                    SourceName: "DocumentHint.cs"
                ),
                "test-document-hint"
            );

            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.CompilationFailed));
            Assert.That(result.Diagnostics.Any(diagnostic =>
                diagnostic.Stage == "authoring" &&
                diagnostic.Message.Contains("Use `doc` for the active Revit document", StringComparison.Ordinal)), Is.True);
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Inline_compile_failure_references_submitted_source_name(UIApplication uiApplication) {
        var workspaceKey = $"test-inline-fail-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        try {
            var service = CreateExecutionService(uiApplication);
            var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    ScriptContent: """
                    public sealed class BrokenInline : PeScriptContainer
                    {
                        public override void Execute()
                        {
                            DoesNotExist();
                        }
                    }
                    """,
                    WorkspaceKey: workspaceKey,
                    SourceName: "SmokeInlineFail.cs"
                ),
                "test-inline-fail"
            );

            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.CompilationFailed));
            Assert.That(result.Diagnostics.Any(diagnostic =>
                    diagnostic.Source != null && diagnostic.Source.Contains("SmokeInlineFail.cs", StringComparison.Ordinal)),
                Is.True);
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Second_request_after_inline_failure_still_succeeds(UIApplication uiApplication) {
        var workspaceKey = $"test-inline-recovery-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        Directory.CreateDirectory(UserPods.SourceDirectory(workspaceKey));

        try {
            File.WriteAllText(
                UserPods.SampleScript(workspaceKey),
                """
                public sealed class WorkspaceScript : PeScriptContainer
                {
                    public override void Execute()
                    {
                        WriteLine("workspace script ran");
                    }
                }
                """
            );
            WritePodManifest(workspaceKey, "src/SampleScript.cs");

            var service = CreateExecutionService(uiApplication);
            var failedResult = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    ScriptContent: """
                    public sealed class BrokenInline : PeScriptContainer
                    {
                        public override void Execute()
                        {
                            DoesNotExist();
                        }
                    }
                    """,
                    WorkspaceKey: workspaceKey
                ),
                "test-inline-first"
            );
            var succeededResult = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    SourcePath: "src/SampleScript.cs",
                    WorkspaceKey: workspaceKey,
                    PodDirectory: UserPods.Root(workspaceKey), SourceBundle: CapturedBundle(workspaceKey)
                ),
                "test-inline-second"
            );

            Assert.That(failedResult.Status, Is.EqualTo(ScriptExecutionStatus.CompilationFailed), DiagnosticWords(failedResult));
            Assert.That(succeededResult.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), DiagnosticWords(succeededResult));
            Assert.That(succeededResult.Output, Does.Contain("workspace script ran"));
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Request_without_script_content_or_source_path_is_rejected(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
            new ExecuteRevitScriptRequest(
                WorkspaceKey: $"test-empty-inline-{Guid.NewGuid():N}"
            ),
            "test-empty-inline"
        );

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(result.Diagnostics.Any(diagnostic =>
            diagnostic.Stage == "normalize"
            && diagnostic.Message.Contains("Provide scriptContent (inline C#) or sourcePath", StringComparison.Ordinal)), Is.True);
    }

    [Test]
    public void Request_with_both_script_content_and_source_path_is_rejected(UIApplication uiApplication) {
        var service = CreateExecutionService(uiApplication);

        var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
            new ExecuteRevitScriptRequest(
                ScriptContent: "WriteLine(\"inline\");",
                SourcePath: @"src\SampleScript.cs",
                WorkspaceKey: $"test-both-sources-{Guid.NewGuid():N}"
            ),
            "test-both-sources"
        );

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(result.Diagnostics.Any(diagnostic =>
            diagnostic.Stage == "normalize"
            && diagnostic.Message.Contains("not both", StringComparison.Ordinal)), Is.True);
    }

    [Test]
    public void A_pod_execution_without_the_host_captured_bundle_is_rejected(UIApplication uiApplication) {
        var result = CreateExecutionService(uiApplication).Execute(uiApplication.ActiveUIDocument?.Document,
            new ExecuteRevitScriptRequest(SourcePath: "src/SampleScript.cs", WorkspaceKey: $"test-no-bundle-{Guid.NewGuid():N}"),
            "test-no-bundle");

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(result.Diagnostics.Any(diagnostic =>
            diagnostic.Stage == "normalize"
            && diagnostic.Message.Contains("host-captured sourceBundle", StringComparison.Ordinal)), Is.True);
    }

    [Test]
    public void Pod_workspace_execution_compiles_all_src_and_uses_helper_files(UIApplication uiApplication) {
        var workspaceKey = $"test-pod-helper-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        Directory.CreateDirectory(UserPods.SourceDirectory(workspaceKey));

        try {
            File.WriteAllText(
                UserPods.SampleScript(workspaceKey),
                """
                public sealed class WorkspaceScript : PeScriptContainer
                {
                    public override void Execute()
                    {
                        WriteLine(WorkspaceHelper.Message);
                    }
                }
                """
            );
            File.WriteAllText(
                Path.Combine(UserPods.SourceDirectory(workspaceKey), "WorkspaceHelper.cs"),
                """
                public static class WorkspaceHelper
                {
                    public const string Message = "pod workspace script ran";
                }

                public sealed class OtherWorkspaceScript : PeScriptContainer
                {
                    public override void Execute()
                    {
                        WriteLine("other workspace script ran");
                    }
                }
                """
            );
            Directory.CreateDirectory(Path.Combine(workspaceRoot, "lib"));
            File.WriteAllText(Path.Combine(workspaceRoot, "lib", "PageHelper.cs"),
                "public static class PageHelper { public const string Message = \"page helper ran\"; }");
            Directory.CreateDirectory(Path.Combine(workspaceRoot, "pages", "check"));
            File.WriteAllText(Path.Combine(workspaceRoot, "pages", "check", "Run.csx"),
                "WriteLine(WorkspaceHelper.Message); WriteLine(PageHelper.Message);");
            File.WriteAllText(Path.Combine(workspaceRoot, "pages", "check", "Unselected.csx"),
                "This is deliberately invalid C# and must not compile.");
            WritePodManifest(workspaceKey, "src/SampleScript.cs", "pages/check/Run.csx");

            var service = CreateExecutionService(uiApplication);
            var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    SourcePath: "src/SampleScript.cs",
                    WorkspaceKey: workspaceKey,
                    PodDirectory: UserPods.Root(workspaceKey), SourceBundle: CapturedBundle(workspaceKey)
                ),
                "test-pod-helper"
            );

            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), DiagnosticWords(result));
            Assert.That(result.Output, Does.Contain("pod workspace script ran"));
            Assert.That(result.Output, Does.Not.Contain("other workspace script ran"));
            Assert.That(result.Attribution!.MemberPath, Is.EqualTo("src/SampleScript.cs"));

            var pageResult = service.Execute(uiApplication.ActiveUIDocument?.Document,
                new ExecuteRevitScriptRequest(SourcePath: "pages/check/Run.csx", WorkspaceKey: workspaceKey,
                    PodDirectory: UserPods.Root(workspaceKey), SourceBundle: CapturedBundle(workspaceKey)), "test-pod-page-helper");
            Assert.That(pageResult.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), DiagnosticWords(pageResult));
            Assert.That(pageResult.Output, Does.Contain("pod workspace script ran").And.Contain("page helper ran"));
            Assert.That(pageResult.Output, Does.Not.Contain("other workspace script ran"));
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Pod_execution_fails_when_a_helper_fails_compilation(UIApplication uiApplication) {
        var workspaceKey = $"test-pod-broken-{Guid.NewGuid():N}";
        var workspaceRoot = UserPods.Root(workspaceKey);
        Directory.CreateDirectory(UserPods.SourceDirectory(workspaceKey));

        try {
            File.WriteAllText(
                UserPods.SampleScript(workspaceKey),
                """
                public sealed class WorkspaceScript : PeScriptContainer
                {
                    public override void Execute()
                    {
                        new BrokenSibling().Nope();
                    }
                }
                """
            );
            File.WriteAllText(
                Path.Combine(UserPods.SourceDirectory(workspaceKey), "BrokenSibling.cs"),
                "public sealed class BrokenSibling { public void Nope( }"
            );
            WritePodManifest(workspaceKey, "src/SampleScript.cs");

            var service = CreateExecutionService(uiApplication);
            var result = service.Execute(uiApplication.ActiveUIDocument?.Document, 
                new ExecuteRevitScriptRequest(
                    SourcePath: "src/SampleScript.cs",
                    WorkspaceKey: workspaceKey,
                    PodDirectory: UserPods.Root(workspaceKey), SourceBundle: CapturedBundle(workspaceKey)
                ),
                "test-pod-broken"
            );

            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.CompilationFailed));
            Assert.That(result.Diagnostics.Any(diagnostic =>
                diagnostic.Stage == "compile" && diagnostic.Severity == ScriptDiagnosticSeverity.Error), Is.True);
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Explicit_inactive_target_has_no_borrowed_ui_selection_and_closed_target_is_refused(UIApplication uiApplication) {
        using var fixture = new ScriptProject(uiApplication);
        var active = fixture.Activate();
        var service = CreateExecutionService(uiApplication);
        var target = uiApplication.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var result = service.Execute(target, new ExecuteRevitScriptRequest(
                "Result(new { title = doc!.Title, hasUiDocument = uidoc != null, selectionCount = selection.Count });"),
                "explicit-inactive-target");
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
            var data = Newtonsoft.Json.Linq.JObject.FromObject(result.Data!);
            Assert.That(data.Value<string>("title"), Is.EqualTo(target.Title));
            Assert.That(data.Value<bool>("hasUiDocument"), Is.False);
            Assert.That(data.Value<int>("selectionCount"), Is.Zero);
            Assert.That(uiApplication.ActiveUIDocument.Document.Equals(active), Is.True);
        } finally { target.Close(false); }
        var closed = service.Execute(target, new ExecuteRevitScriptRequest("throw new Exception(\"must not run\");"), "closed-target");
        Assert.That(closed.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
        Assert.That(closed.Diagnostics.Any(d => d.Message.Contains("lifetime")), Is.True);
        Assert.That(uiApplication.ActiveUIDocument.Document.Equals(active), Is.True);
    }

    private static ScriptProjectGenerator CreateProjectGenerator() =>
        new(new CsProjReader());

    private static string DiagnosticWords(ExecuteRevitScriptData result) =>
        string.Join("; ", result.Diagnostics.Select(diagnostic => $"{diagnostic.Stage}: {diagnostic.Message}"));

    private static RevitScriptExecutionService CreateExecutionService(UIApplication uiApplication) =>
        RevitScriptExecutionService.CreateDefault(() => uiApplication);

    private sealed class ScriptProject(UIApplication ui) : IDisposable {
        public Document Document { get; private set; } = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        private string? _directory;

        public Document Activate() {
            if (ui.ActiveUIDocument?.Document is { } active) return active;
            this._directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("scripting-active-document");
            var path = Path.Combine(this._directory, "Scripting.rvt");
            this.Document.SaveAs(path, new SaveAsOptions());
            Assert.That(this.Document.Close(false), Is.True);
            return this.Document = ui.OpenAndActivateDocument(path).Document;
        }

        public void Dispose() {
            if (this._directory != null)
                RevitFamilyFixtureHarness.CloseWorksharingFixture(ui, this._directory, true, this.Document);
            else if (this.Document.IsValidObject)
                Assert.That(this.Document.Close(false), Is.True);
        }
    }

    private static ScriptPodSourceBundle CapturedBundle(string workspaceKey) {
        var root = UserPods.Root(workspaceKey);
        return new ScriptPodSourceBundle(Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories)
            .Select(path => new ScriptPodSourceFile(path.Substring(root.Length + 1).Replace('\\', '/'), Convert.ToBase64String(File.ReadAllBytes(path))))
            .ToList());
    }

    private static void WritePodManifest(string workspaceKey, params string[] entrypointSourcePaths) =>
        File.WriteAllText(
            UserPods.PodManifest(workspaceKey),
            CreatePodManifestText(workspaceKey, entrypointSourcePaths)
        );

    private static string CreatePodManifestText(
        string workspaceKey,
        IReadOnlyList<string> entrypointSourcePaths
    ) {
        var entrypoints = string.Join(",\n", entrypointSourcePaths.Select(sourcePath =>
            $$"""
                { "sourcePath": "{{sourcePath.Replace("\\", "/")}}" }
              """));

        return $$"""
            {
              "schemaVersion": 2,
              "id": "{{workspaceKey}}",
              "name": "{{workspaceKey}}",
              "version": "1.0.0",
              "entrypoints": [
            {{entrypoints}}
              ]
            }
            """;
    }

    private static void DeleteWorkspace(string workspaceRoot) {
        try {
            if (Directory.Exists(workspaceRoot))
                Directory.Delete(workspaceRoot, true);
        } catch {
        }
    }
}
