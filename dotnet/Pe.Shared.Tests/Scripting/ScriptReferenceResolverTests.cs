using Pe.Revit.Scripting.Context;
using Pe.Revit.Scripting.References;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Revit.Tests;

[TestFixture, NonParallelizable]
public sealed class ScriptReferenceResolverTests {
    [Test]
    public void Hint_path_resolution_succeeds_for_existing_dll() {
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var assemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var projectContent = $$"""
                               <Project Sdk="Microsoft.NET.Sdk">
                                 <ItemGroup>
                                   <Reference Include="Pe.Revit.Scripting">
                                     <HintPath>{{assemblyPath}}</HintPath>
                                   </Reference>
                                 </ItemGroup>
                               </Project>
                               """;

        var result = resolver.Resolve(projectContent, Path.GetTempPath());

        Assert.That(result.CompileReferencePaths, Does.Contain(assemblyPath));
        Assert.That(result.RuntimeReferencePaths, Does.Contain(assemblyPath));
        Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error),
            Is.False);
    }

    [Test]
    public void Revit_year_placeholder_hint_path_resolution_succeeds_for_existing_dll() {
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var workspaceRoot = Path.Combine(Path.GetTempPath(), $"pe-script-year-local-{Guid.NewGuid():N}");
        var assemblyPath = Path.Combine(workspaceRoot, "lib", "2025", "Yeared.Local.dll");
        Directory.CreateDirectory(Path.GetDirectoryName(assemblyPath)!);
        File.WriteAllBytes(assemblyPath, [1, 2, 3, 4]);
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <ItemGroup>
                                 <Reference Include="Yeared.Local">
                                   <HintPath>lib\$(RevitYear)\Yeared.Local.dll</HintPath>
                                 </Reference>
                               </ItemGroup>
                             </Project>
                             """;

        try {
            var result = resolver.Resolve(projectContent, workspaceRoot, "2025");

            Assert.That(result.CompileReferencePaths, Does.Contain(assemblyPath));
            Assert.That(result.RuntimeReferencePaths, Does.Contain(assemblyPath));
            Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error),
                Is.False);
        } finally {
            DeleteWorkspace(workspaceRoot);
        }
    }

    [Test]
    public void Package_reference_resolution_succeeds_for_exact_installed_version() {
        using var packageCache = new TemporaryPackageCache();
        var packageDll = packageCache.AddPackage("Example.Package", "1.2.3", "net8.0", "Example.Package.dll");
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <PropertyGroup>
                                 <TargetFramework>net8.0-windows</TargetFramework>
                               </PropertyGroup>
                               <ItemGroup>
                                 <PackageReference Include="Example.Package" Version="1.2.3" />
                               </ItemGroup>
                             </Project>
                             """;

        var originalNugetPackages = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", packageCache.RootPath);
        try {
            var result = resolver.Resolve(projectContent, Path.GetTempPath());
            Assert.That(result.CompileReferencePaths, Does.Contain(packageDll));
            Assert.That(result.RuntimeReferencePaths, Does.Contain(packageDll));
            Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error),
                Is.False);
        } finally {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", originalNugetPackages);
        }
    }

    [TestCase("net8.0-windows", "net8.0", "win-x64")]
    [TestCase("net48", "netstandard2.0", "win10-x64")]
    public void Windows_implementation_is_chosen_separately_from_the_nearest_reference(string target, string tfm, string rid) {
        using var cache = new TemporaryPackageCache();
        var assembly = typeof(PeScriptContainer).Assembly.Location;
        string Add(string folder) {
            var path = Path.GetFullPath(Path.Combine(cache.RootPath, "bindings", "1.0.0", folder, Path.GetFileName(assembly)));
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.Copy(assembly, path);
            return path;
        }
        var reference = Add($"ref/{tfm}");
        var implementation = Add($"runtimes/{rid}/lib/{tfm}");
        Add($"lib/{tfm}");
        Add("ref/net9.0");
        Add($"runtimes/linux-x64/lib/{tfm}");
        var before = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        try {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", cache.RootPath);
            var project = $$"""
                <Project>
                    <PropertyGroup><TargetFramework>{{target}}</TargetFramework></PropertyGroup>
                    <ItemGroup><PackageReference Include="Bindings" Version="1.0.0" /></ItemGroup>
                </Project>
                """;
            var result = new ScriptReferenceResolver(new CsProjReader()).Resolve(project, cache.RootPath);
            Assert.That(result.CompileReferencePaths, Is.EqualTo(new[] { reference }));
            Assert.That(result.RuntimeReferencePaths, Is.EqualTo(new[] { implementation }));
        } finally { Environment.SetEnvironmentVariable("NUGET_PACKAGES", before); }
    }

    [Test]
    public void Wildcard_package_resolution_selects_highest_matching_version() {
        using var packageCache = new TemporaryPackageCache();
        _ = packageCache.AddPackage("Example.Package", "1.2.0", "net8.0", "Example.Package.dll");
        var latestDll = packageCache.AddPackage("Example.Package", "1.2.5", "net8.0", "Example.Package.dll");
        _ = packageCache.AddPackage("Example.Package", "1.3.0", "net8.0", "Example.Package.dll");
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <PropertyGroup>
                                 <TargetFramework>net8.0-windows</TargetFramework>
                               </PropertyGroup>
                               <ItemGroup>
                                 <PackageReference Include="Example.Package" Version="1.2.*" />
                               </ItemGroup>
                             </Project>
                             """;

        var originalNugetPackages = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", packageCache.RootPath);
        try {
            var result = resolver.Resolve(projectContent, Path.GetTempPath());
            Assert.That(result.CompileReferencePaths, Does.Contain(latestDll));
            Assert.That(result.RuntimeReferencePaths, Does.Contain(latestDll));
            Assert.That(
                result.CompileReferencePaths.Any(path => path.Contains("1.3.0", StringComparison.OrdinalIgnoreCase)),
                Is.False);
        } finally {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", originalNugetPackages);
        }
    }

    [Test]
    public void Revit_year_placeholder_package_version_selects_matching_installed_version() {
        using var packageCache = new TemporaryPackageCache();
        var packageDll = packageCache.AddPackage("Yeared.Package", "2025.2.0", "net8.0", "Yeared.Package.dll");
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <PropertyGroup>
                                 <TargetFramework>net8.0-windows</TargetFramework>
                               </PropertyGroup>
                               <ItemGroup>
                                 <PackageReference Include="Yeared.Package" Version="$(RevitYear).*" />
                               </ItemGroup>
                             </Project>
                             """;

        var originalNugetPackages = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", packageCache.RootPath);
        try {
            var result = resolver.Resolve(projectContent, Path.GetTempPath(), "2025");
            Assert.That(result.CompileReferencePaths, Does.Contain(packageDll));
            Assert.That(result.RuntimeReferencePaths, Does.Contain(packageDll));
            Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error),
                Is.False);
        } finally {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", originalNugetPackages);
        }
    }

    [Test]
    public void Missing_or_incompatible_package_produces_diagnostics_without_throwing() {
        using var packageCache = new TemporaryPackageCache();
        packageCache.AddPackage("Broken.Package", "1.0.0", "net9.0", "Broken.Package.dll");
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <PropertyGroup>
                                 <TargetFramework>net48</TargetFramework>
                               </PropertyGroup>
                               <ItemGroup>
                                 <PackageReference Include="Broken.Package" Version="1.0.0" />
                               </ItemGroup>
                             </Project>
                             """;

        var originalNugetPackages = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", packageCache.RootPath);
        try {
            var result = resolver.Resolve(projectContent, Path.GetTempPath());
            Assert.That(result.CompileReferencePaths, Is.Empty);
            Assert.That(result.RuntimeReferencePaths, Is.Empty);
            Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error),
                Is.True);
        } finally {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", originalNugetPackages);
        }
    }

    [Test]
    public void Strict_resolution_rejects_package_that_has_compile_assets_without_runtime_assets() {
        using var packageCache = new TemporaryPackageCache();
        _ = packageCache.AddPackageReferenceOnly("CompileOnly.Package", "1.0.0", "net8.0", "CompileOnly.Package.dll");
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <PropertyGroup>
                                 <TargetFramework>net8.0-windows</TargetFramework>
                               </PropertyGroup>
                               <ItemGroup>
                                 <PackageReference Include="CompileOnly.Package" Version="1.0.0" />
                               </ItemGroup>
                             </Project>
                             """;

        var originalNugetPackages = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", packageCache.RootPath);
        try {
            var result = resolver.Resolve(projectContent, Path.GetTempPath());
            Assert.That(result.CompileReferencePaths, Is.Not.Empty);
            Assert.That(result.RuntimeReferencePaths, Is.Empty);
            Assert.That(result.Diagnostics.Any(diagnostic =>
                    diagnostic.Severity == ScriptDiagnosticSeverity.Error
                    && diagnostic.Message.Contains("no compatible runtime assemblies",
                        StringComparison.OrdinalIgnoreCase)),
                Is.True);
        } finally {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", originalNugetPackages);
        }
    }

    [Test]
    public void Strict_resolution_uses_already_loaded_runtime_assembly_for_compile_only_package_when_available() {
        using var packageCache = new TemporaryPackageCache();
        var loadedAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        var compileAssemblyPath = packageCache.AddPackageReferenceOnly(
            "CompileOnly.RuntimeBacked.Package",
            "1.0.0",
            "net8.0",
            Path.GetFileName(loadedAssemblyPath)
        );
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <PropertyGroup>
                                 <TargetFramework>net8.0-windows</TargetFramework>
                               </PropertyGroup>
                               <ItemGroup>
                                 <PackageReference Include="CompileOnly.RuntimeBacked.Package" Version="1.0.0" />
                               </ItemGroup>
                             </Project>
                             """;

        var originalNugetPackages = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", packageCache.RootPath);
        try {
            var result = resolver.Resolve(projectContent, Path.GetTempPath());
            Assert.That(result.CompileReferencePaths, Does.Contain(compileAssemblyPath));
            Assert.That(result.RuntimeReferencePaths, Does.Contain(loadedAssemblyPath));
            Assert.That(result.Diagnostics.Any(diagnostic =>
                    diagnostic.Severity == ScriptDiagnosticSeverity.Error
                    && diagnostic.Message.Contains("no compatible runtime assemblies",
                        StringComparison.OrdinalIgnoreCase)),
                Is.False);
        } finally {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", originalNugetPackages);
        }
    }

    [Test]
    public void Strict_resolution_does_not_duplicate_already_loaded_runtime_diagnostics() {
        using var packageCache = new TemporaryPackageCache();
        var loadedAssemblyPath = typeof(PeScriptContainer).Assembly.Location;
        _ = packageCache.AddPackageReferenceOnly(
            "CompileOnly.RuntimeBacked.Package",
            "1.0.0",
            "net8.0",
            Path.GetFileName(loadedAssemblyPath)
        );
        var resolver = new ScriptReferenceResolver(new CsProjReader());
        var projectContent = """
                             <Project Sdk="Microsoft.NET.Sdk">
                               <PropertyGroup>
                                 <TargetFramework>net8.0-windows</TargetFramework>
                               </PropertyGroup>
                               <ItemGroup>
                                 <PackageReference Include="CompileOnly.RuntimeBacked.Package" Version="1.0.0" />
                               </ItemGroup>
                             </Project>
                             """;

        var originalNugetPackages = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        Environment.SetEnvironmentVariable("NUGET_PACKAGES", packageCache.RootPath);
        try {
            var result = resolver.Resolve(projectContent, Path.GetTempPath());
            var alreadyLoadedMessages = result.Diagnostics
                .Where(diagnostic => diagnostic.Message.Contains("Using already-loaded runtime assembly",
                    StringComparison.OrdinalIgnoreCase))
                .ToList();
            var duplicateResolvedRuntimeMessages = result.Diagnostics
                .Where(diagnostic =>
                    diagnostic.Message.Contains("Resolved package runtime assembly", StringComparison.OrdinalIgnoreCase)
                    && diagnostic.Message.Contains(Path.GetFileName(loadedAssemblyPath),
                        StringComparison.OrdinalIgnoreCase))
                .ToList();

            Assert.That(alreadyLoadedMessages.Count, Is.EqualTo(1));
            Assert.That(duplicateResolvedRuntimeMessages, Is.Empty);
        } finally {
            Environment.SetEnvironmentVariable("NUGET_PACKAGES", originalNugetPackages);
        }
    }

    private static void DeleteWorkspace(string workspaceRoot) {
        try {
            if (Directory.Exists(workspaceRoot))
                Directory.Delete(workspaceRoot, true);
        } catch {
            // Best effort temp cleanup.
        }
    }

    private sealed class TemporaryPackageCache : IDisposable {
        public TemporaryPackageCache() {
            this.RootPath = Path.Combine(Path.GetTempPath(), $"pe-script-package-cache-{Guid.NewGuid():N}");
            Directory.CreateDirectory(this.RootPath);
        }

        public string RootPath { get; }

        public void Dispose() => DeleteWorkspace(this.RootPath);

        public string AddPackage(
            string packageName,
            string version,
            string framework,
            string assemblyFileName
        ) {
            var assemblyPath = Path.Combine(
                this.RootPath,
                packageName.ToLowerInvariant(),
                version,
                "lib",
                framework,
                assemblyFileName
            );
            Directory.CreateDirectory(Path.GetDirectoryName(assemblyPath)!);
            File.WriteAllBytes(assemblyPath, [1, 2, 3, 4]);
            return assemblyPath;
        }

        public string AddPackageReferenceOnly(
            string packageName,
            string version,
            string framework,
            string assemblyFileName
        ) {
            var assemblyPath = Path.Combine(
                this.RootPath,
                packageName.ToLowerInvariant(),
                version,
                "ref",
                framework,
                assemblyFileName
            );
            Directory.CreateDirectory(Path.GetDirectoryName(assemblyPath)!);
            File.WriteAllBytes(assemblyPath, [1, 2, 3, 4]);
            return assemblyPath;
        }
    }
}
