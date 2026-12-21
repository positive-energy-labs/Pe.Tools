using System.Text.RegularExpressions;
using Build.Options;
using JetBrains.Annotations;
using Microsoft.Extensions.Options;
using ModularPipelines.Context;
using ModularPipelines.Git.Extensions;
using ModularPipelines.Git.Options;
using ModularPipelines.Modules;
using ModularPipelines.Options;

namespace Build.Modules;

public sealed class ResolveVersioningModule(IOptions<BuildOptions> buildOptions) : Module<ResolveVersioningResult> {
    protected override async Task<ResolveVersioningResult?> ExecuteAsync(IModuleContext context,
        CancellationToken cancellationToken) {
        var version = ReadManifestVersion();
        if (!string.IsNullOrEmpty(buildOptions.Value.Version) && buildOptions.Value.Version != version)
            throw new InvalidOperationException(
                $"Build__Version cannot override product.payloads.json: declared '{version}', received '{buildOptions.Value.Version}'.");

        var versioning = await CreateFromVersionStringAsync(context, version);
        context.Summary.KeyValue("Build", "Version", versioning.Version);
        return versioning;
    }

    private static string ReadManifestVersion() {
        for (var dir = new DirectoryInfo(Directory.GetCurrentDirectory()); dir is not null; dir = dir.Parent) {
            var file = Path.Combine(dir.FullName, "product.payloads.json");
            if (!File.Exists(file)) continue;

            var match = Regex.Match(File.ReadAllText(file), "(?<=\"version\"\\s*:\\s*\")[^\"]+");
            if (match.Success) return match.Value;

            throw new InvalidOperationException($"product.payloads.json at {file} has no \"version\" value.");
        }

        throw new InvalidOperationException(
            "No release version resolved: add a \"version\" field to product.payloads.json at the repo root.");
    }

    private static async Task<ResolveVersioningResult> CreateFromVersionStringAsync(IModuleContext context,
        string version) {
        return new ResolveVersioningResult {
            Version = version,
            IsPrerelease = version.Contains('-'),
            PreviousVersion = await FetchPreviousVersionAsync(context)
        };
    }

    private static async Task<string> FetchPreviousVersionAsync(IModuleContext context) {
        var describeResult = await context.Git().Commands.Describe(
            new GitDescribeOptions { Tags = true, Abbrev = "0", Arguments = ["HEAD^"] },
            new CommandExecutionOptions { ThrowOnNonZeroExitCode = false, LogSettings = CommandLoggingOptions.Silent });

        var previousTag = describeResult.StandardOutput.Trim();
        if (!string.IsNullOrWhiteSpace(previousTag)) return previousTag;

        var revisionResult = await context.Git().Commands.RevList(
            new GitRevListOptions {
                MaxParents = "0",
                MaxCount = "1",
                Pretty = "format:%H",
                Arguments = ["HEAD"],
                NoCommitHeader = true
            },
            new CommandExecutionOptions { LogSettings = CommandLoggingOptions.Silent });

        return revisionResult.StandardOutput.Trim();
    }
}

[PublicAPI]
public sealed record ResolveVersioningResult {
    public required string Version { get; init; }

    public required bool IsPrerelease { get; init; }

    public required string PreviousVersion { get; init; }
}
