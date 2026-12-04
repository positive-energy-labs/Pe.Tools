using Pe.Aps.Core;
using Pe.Aps.DesignAutomation;
using Pe.Shared.RevitVersions;
using System.Diagnostics;
using System.Globalization;
using System.IO;

namespace Pe.Dev.RevitAutomation;

internal sealed class AutomationShellDeploymentService {
    private const string WorkerName = "Pe.Dev.RevitAutomation.Worker";
    private readonly DesignAutomationDeploymentService _deployment = new();

    public async Task<ResolvedAutomationShellIds> EnsureReadyAsync(
        string repoRoot,
        RevitAutomationSettings settings,
        RevitVersionSpec spec,
        Func<AutomationApiClient> createAutomationClient,
        Action<string>? log,
        CancellationToken cancellationToken
    ) {
        var shellIds = RevitAutomationShellDefinitions.ForYear(settings, spec.Year);
        await EnsureReadyAsync(repoRoot, shellIds, spec, createAutomationClient, log, cancellationToken)
            .ConfigureAwait(false);
        return shellIds;
    }

    public async Task EnsureReadyAsync(
        string repoRoot,
        ResolvedAutomationShellIds shellIds,
        RevitVersionSpec spec,
        Func<AutomationApiClient> createAutomationClient,
        Action<string>? log,
        CancellationToken cancellationToken
    ) {
        var bundle = await PackWorkerAsync(repoRoot, spec, log, cancellationToken).ConfigureAwait(false);

        await EnsureReadyAsync(
                createAutomationClient(),
                shellIds,
                spec,
                bundle,
                log,
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    private static async Task<byte[]> PackWorkerAsync(
        string repoRoot, RevitVersionSpec spec, Action<string>? log, CancellationToken cancellationToken
    ) {
        var year = spec.Year.ToString(CultureInfo.InvariantCulture);
        var project = Path.Combine(repoRoot, "dotnet", WorkerName, WorkerName + ".csproj");
        // Each invocation owns the SDK stage and outputs, including concurrent packs for one year.
        var artifacts = Path.Combine(repoRoot, ".artifacts", "automation", Guid.NewGuid().ToString("N"));
        var packages = Path.Combine(artifacts, "packages");
        var start = new ProcessStartInfo("dotnet") {
            WorkingDirectory = repoRoot,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            ArgumentList = {
                "build", project, "-c", $"Release.{spec.ConfigurationSuffix}", "-t:PeCreateAppBundle",
                "-p:PeIsolatedBuild=true", $"-p:PeRevitYears={year}", $"-p:PeDefaultRevitYear={year}",
                $"-p:PeArtifactsRoot={artifacts}{Path.DirectorySeparatorChar}", $"-p:PeAppBundleOutputRoot={packages}"
            }
        };
        log?.Invoke($"Packaging the Revit {year} worker with the SDK");
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start the SDK appbundle build.");
        var output = process.StandardOutput.ReadToEndAsync(cancellationToken);
        var errors = process.StandardError.ReadToEndAsync(cancellationToken);
        await process.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
        if (process.ExitCode != 0)
            throw new InvalidOperationException($"SDK appbundle build exited {process.ExitCode}.\n{await output}\n{await errors}");
        return await File.ReadAllBytesAsync(Path.Combine(packages, $"{WorkerName}.{year}.appbundle.zip"), cancellationToken)
            .ConfigureAwait(false);
    }

    private async Task EnsureReadyAsync(
        AutomationApiClient automationClient,
        ResolvedAutomationShellIds shellIds,
        RevitVersionSpec spec,
        byte[] packageContents,
        Action<string>? log,
        CancellationToken cancellationToken
    ) {
        await this._deployment.EnsureDeploymentAsync(
                automationClient,
                new AutomationAppBundleSpec {
                    Id = shellIds.AppBundleId,
                    Package = shellIds.AppBundleId,
                    Engine = spec.DesignAutomationEngine,
                    Description = "Pe.Tools Revit automation shell",
                    AliasId = shellIds.AliasId
                },
                RevitAutomationShellDefinitions.CreateActivitySpec(shellIds, spec.DesignAutomationEngine),
                packageContents,
                log,
                cancellationToken
            )
            .ConfigureAwait(false);
    }
}
