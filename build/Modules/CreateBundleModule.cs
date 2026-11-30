using Build.Options;
using Microsoft.Extensions.Options;
using ModularPipelines.Attributes;
using ModularPipelines.Context;
using ModularPipelines.Git.Extensions;
using ModularPipelines.Modules;
using Pe.Shared.RevitVersions;
using Shouldly;

namespace Build.Modules;

[DependsOn<ResolveVersioningModule>]
[DependsOn<ResolveBuildMatrixModule>]
[DependsOn<ResolveBuildLayoutModule>]
[DependsOn<ResolvePackageSigningModule>]
[DependsOn<CleanProjectModule>(Optional = true)]
public sealed class CreateBundleModule(IOptions<BuildOptions> buildOptions) : Module {
    protected override async Task ExecuteModuleAsync(IModuleContext context, CancellationToken cancellationToken) {
        var matrixResult = await context.GetModule<ResolveBuildMatrixModule>();
        var layoutResult = await context.GetModule<ResolveBuildLayoutModule>();
        var signingResult = await context.GetModule<ResolvePackageSigningModule>();
        var matrix = matrixResult.ValueOrDefault!;
        var layout = layoutResult.ValueOrDefault!;
        var signing = signingResult.ValueOrDefault!;
        var rootDirectory = context.Git().RootDirectory;
        var appProjectPath = BuildProjectDiscovery.FindSingleProjectByKind(rootDirectory.Path, "RevitAddin");
        var appAssemblyName = BuildProjectDiscovery.AssemblyName(appProjectPath);
        var configurations = matrix.ResolveConfigurations(BuildConfigurationGroup.Pack, buildOptions.Value.Configuration);
        configurations.ShouldNotBeEmpty("No configurations were found to create a bundle.");

        var revitYears = configurations
            .Select(ResolveRevitYear)
            .Distinct()
            .Order()
            .ToArray();
        revitYears.ShouldNotBeEmpty("No Revit years were found to create a bundle.");
        var desktopYears = matrix.PackConfigurations.Select(ResolveRevitYear).ToArray();
        if (revitYears.Except(desktopYears).Any())
            throw new InvalidOperationException($"Desktop packaging supports Revit {string.Join(", ", desktopYears)}.");

        Directory.CreateDirectory(layout.Artifacts.BundlePackagesRoot);
        var bundleZipPath = Path.Combine(layout.Artifacts.BundlePackagesRoot, $"{appAssemblyName}.bundle.zip");
        var bundleStagingDir = Path.Combine(layout.Artifacts.PackagesRoot, ".stage", "revit-bundles", $"{appAssemblyName}.bundle");
        var publishStagingRoot = layout.GetSdkInstallerRevitPayloadRoot();

        if (File.Exists(bundleZipPath))
            File.Delete(bundleZipPath);

        // The SDK requires the default year to be in the matrix for this isolated package build.
        (string, string?)[] narrowedDefault = revitYears.Length == 1
            ? [("PeDefaultRevitYear", revitYears[0].ToString())]
            : [];
        await BuildDotNetCli.BuildTargetQuietAsync(
            context,
            appProjectPath,
            configurations[0],
            "PeCreateBundle",
            [
                ("PeIsolatedBuild", "true"),
                ("DeployAddin", "false"),
                ("LaunchRevit", "false"),
                ("PeRevitYears", string.Join(";", revitYears)),
                .. narrowedDefault,
                ("PePublishStagingRoot", publishStagingRoot),
                ("PeBundleStagingDir", bundleStagingDir),
                ("PeBundleZipPath", bundleZipPath),
                .. signing.BuildProperties
            ],
            cancellationToken
        ).ConfigureAwait(false);

        foreach (var year in revitYears)
            signing.VerifyPublishedAddin(Path.Combine(publishStagingRoot, year.ToString()));

        if (Directory.Exists(bundleStagingDir))
            Directory.Delete(bundleStagingDir, true);

        File.Exists(bundleZipPath).ShouldBeTrue($"SDK bundle target did not produce '{bundleZipPath}'.");
        context.Summary.KeyValue("Artifacts", "Bundle", bundleZipPath);
    }

    private static int ResolveRevitYear(string configuration) {
        if (RevitVersionCatalog.TryResolveFromConfiguration(configuration, out var spec))
            return spec.Year;

        throw new InvalidOperationException($"Could not resolve a Revit year from configuration '{configuration}'.");
    }
}
