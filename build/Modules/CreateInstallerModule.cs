using Build.Options;
using System.Diagnostics;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using ModularPipelines.Attributes;
using ModularPipelines.Context;
using ModularPipelines.FileSystem;
using ModularPipelines.Git.Extensions;
using ModularPipelines.Modules;
using ModularPipelines.Options;
using Pe.Shared.Product;
using Pe.Shared.RevitVersions;
using Shouldly;
using File = ModularPipelines.FileSystem.File;

namespace Build.Modules;

/// <summary>
///     Build the product-specific Host and Pea sources, consume the Revit payload from
///     CreateBundleModule, then delegate MSI composition to the SDK.
/// </summary>
[DependsOn<ResolveVersioningModule>]
[DependsOn<ResolveBuildMatrixModule>]
[DependsOn<ResolveBuildLayoutModule>]
[DependsOn<CreateBundleModule>]
[DependsOn<ResolvePackageSigningModule>]
public sealed class CreateInstallerModule(IOptions<BuildOptions> buildOptions) : Module {
    private const string SourceManifestFileName = "product.payloads.json";

    protected override async Task ExecuteModuleAsync(IModuleContext context, CancellationToken cancellationToken) {
        var versioningResult = await context.GetModule<ResolveVersioningModule>();
        var matrixResult = await context.GetModule<ResolveBuildMatrixModule>();
        var layoutResult = await context.GetModule<ResolveBuildLayoutModule>();
        var signingResult = await context.GetModule<ResolvePackageSigningModule>();
        var versioning = versioningResult.ValueOrDefault!;
        var matrix = matrixResult.ValueOrDefault!;
        var layout = layoutResult.ValueOrDefault!;
        var signing = signingResult.ValueOrDefault!;
        var rootDirectory = context.Git().RootDirectory;
        Directory.CreateDirectory(layout.Artifacts.ReceiptsRoot);
        System.IO.File.Delete(layout.GetInstallerReceiptPath(versioning.Version));

        // Presence check only: the payload name/entry now come from the checked-in manifest, but the
        // build still asserts the repo has exactly one RevitAddin project to stage.
        _ = BuildProjectDiscovery.AssemblyName(
            BuildProjectDiscovery.FindSingleProjectByKind(rootDirectory.Path, "RevitAddin")
        );
        var sourceManifestPath = Path.Combine(rootDirectory.Path, SourceManifestFileName);
        System.IO.File.Exists(sourceManifestPath)
            .ShouldBeTrue($"Checked-in payload manifest not found: {sourceManifestPath}");

        if (!string.IsNullOrWhiteSpace(buildOptions.Value.Configuration))
            throw new InvalidOperationException(
                "Installer packaging requires every desktop Revit year in product.payloads.json. Omit --configuration."
            );
        var configurations = matrix.PackConfigurations.ToArray();
        var revitPayloadRoot = layout.GetSdkInstallerRevitPayloadRoot();
        var targetDirectories = configurations.Select(configuration => {
            RevitVersionCatalog.TryResolveFromConfiguration(configuration, out var spec)
                .ShouldBeTrue($"Installer configuration '{configuration}' does not map to a Revit year.");
            return Path.Combine(revitPayloadRoot, spec.Year.ToString());
        }).ToArray();

        var missingDirectories = targetDirectories.Where(path => !Directory.Exists(path)).ToArray();
        missingDirectories.ShouldBeEmpty(
            $"Installer packaging requires every Revit publish directory. Missing: {string.Join(", ", missingDirectories)}"
        );
        context.Logger.LogInformation(
            "Installer will include {Count} Revit publish directories: {Directories}",
            targetDirectories.Length,
            string.Join(", ", targetDirectories)
        );
        // Install once before the parallel payload builds can race to populate a fresh workspace.
        await context.Shell.Command.ExecuteCommandLineTool(
            new GenericCommandLineToolOptions(ResolveTsTool(rootDirectory.Path, "vp")) {
                Arguments = ["i", "--frozen-lockfile", "--prefer-offline"]
            },
            new CommandExecutionOptions { WorkingDirectory = Path.Combine(rootDirectory.Path, "ts") },
            cancellationToken
        );
        await Task.WhenAll(
            PublishAppAsync(context, rootDirectory, layout.Artifacts.PublishRoot, ReadPayload(sourceManifestPath, "host"), "Pe.Host.Launcher", signing, cancellationToken),
            PublishAppAsync(context, rootDirectory, layout.Artifacts.PublishRoot, ReadPayload(sourceManifestPath, "pea"), "Pea.Launcher", signing, cancellationToken),
            PublishSpaceRunnerAsync(context, rootDirectory, ReadPayload(sourceManifestPath, "space"), signing, cancellationToken),
            StageT3Async(context, rootDirectory, ReadPayload(sourceManifestPath, "t3"), cancellationToken)
        );
        await StageNodeAsync(rootDirectory, ReadPayload(sourceManifestPath, "runtime"), signing, cancellationToken);

        Directory.CreateDirectory(layout.Artifacts.InstallerPackagesRoot);
        foreach (var existingInstallerPath in Directory.EnumerateFiles(layout.Artifacts.InstallerPackagesRoot, "*.msi"))
            System.IO.File.Delete(existingInstallerPath);

        var sdkInstallerOutputRoot = layout.GetSdkInstallerOutputRoot();
        if (Directory.Exists(sdkInstallerOutputRoot)) {
            foreach (var existingInstallerPath in Directory.EnumerateFiles(sdkInstallerOutputRoot, "*.msi"))
                System.IO.File.Delete(existingInstallerPath);
        }

        context.Logger.LogInformation(
            "Running SDK MSI helper. Manifest={Manifest}; output={Output}",
            sourceManifestPath,
            sdkInstallerOutputRoot
        );
        var msiArguments = new List<string> {
            "tool",
            "run",
            "pe-revit",
            "--",
            "msi",
            "--await-signing",
            "--json",
            "--manifest",
            sourceManifestPath
        };
        if (versioning.IsPrerelease)
            msiArguments.Add("--allow-prerelease-msi");

        var start = new ProcessStartInfo("dotnet", msiArguments) {
            WorkingDirectory = rootDirectory.Path,
            RedirectStandardInput = true, RedirectStandardError = true, RedirectStandardOutput = true
        };
        start.Environment["PeReceiptsRoot"] = layout.Artifacts.ReceiptsRoot;
        start.Environment.Remove("PE_CODESIGN_PFX_PASSWORD");
        using var sdk = Process.Start(start) ?? throw new InvalidOperationException("Failed to start the SDK MSI helper.");
        var packagePath = await SignInstallerAsync(sdk, layout, versioning.Version, signing, cancellationToken);
        context.Summary.KeyValue("Artifacts", "Installer", new File(packagePath).Path);
    }

    private static async Task<string> SignInstallerAsync(Process sdk, ProductLayoutAuthority layout, string version,
        PackageSigningResult signing, CancellationToken cancellationToken) {
        var receiptPath = layout.GetInstallerReceiptPath(version);
        var result = sdk.StandardOutput.ReadToEndAsync(cancellationToken);
        var errors = new System.Text.StringBuilder();
        string? packagePath = null;
        try {
            while (await sdk.StandardError.ReadLineAsync(cancellationToken) is { } line) {
                if (line != "msi.ready-for-signing" || packagePath is not null) {
                    errors.AppendLine(line);
                    continue;
                }

                packagePath = SignAndCopy(layout, version, signing);
                // The SDK independently hashes its output. Confirm the distributed copy matches it.
                using var verified = System.IO.File.OpenRead(packagePath);
                var digest = await SHA256.HashDataAsync(verified, cancellationToken);
                await sdk.StandardInput.WriteLineAsync(Convert.ToHexString(digest));
                sdk.StandardInput.Close();
            }
            await sdk.WaitForExitAsync(cancellationToken);
            var answer = await result;
            if (sdk.ExitCode != 0 || packagePath is null)
                throw new InvalidOperationException($"SDK MSI packaging failed ({sdk.ExitCode}): {errors}{answer}");
            System.IO.File.Exists(receiptPath).ShouldBeTrue($"Missing SDK installer receipt: {receiptPath}");
            return packagePath;
        } catch {
            if (!sdk.HasExited) sdk.Kill(entireProcessTree: true);
            await sdk.WaitForExitAsync(CancellationToken.None);
            System.IO.File.Delete(receiptPath);
            if (packagePath is not null) System.IO.File.Delete(packagePath);
            throw;
        }
    }

    private static string SignAndCopy(ProductLayoutAuthority layout, string version, PackageSigningResult signing) {
        var sdkInstallerOutputRoot = layout.GetSdkInstallerOutputRoot();
        var outputFile = Directory.GetFiles(sdkInstallerOutputRoot, "*.msi")
            .ShouldHaveSingleItem("SDK MSI helper must produce exactly one installer");
        Path.GetFileName(outputFile).ShouldBe($"{ProductIdentity.ProductName}-{version}.msi");
        signing.SignAndVerifyFile(outputFile);
        var packagePath = Path.Combine(layout.Artifacts.InstallerPackagesRoot, Path.GetFileName(outputFile));
        System.IO.File.Copy(outputFile, packagePath, true);
        return packagePath;
    }

    private static async Task PublishAppAsync(
        IModuleContext context,
        Folder rootDirectory,
        string publishRoot,
        Payload payload,
        string project,
        PackageSigningResult signing,
        CancellationToken cancellationToken
    ) {
        await RunPayloadBuildAsync(context, rootDirectory, payload, cancellationToken);
        var output = Path.Combine(rootDirectory.Path, payload.Source);
        var launcher = Path.Combine(rootDirectory.Path, "dotnet", "Pe.Host.Launcher", project + ".csproj");
        var publish = Path.Combine(publishRoot, "installer", "launchers", payload.Name);
        await context.Shell.Command.ExecuteCommandLineTool(
            new GenericCommandLineToolOptions("dotnet") {
                Arguments = ["publish", launcher, "-c", "Release", "-r", "win-x64", "-o", publish]
            },
            new CommandExecutionOptions { WorkingDirectory = rootDirectory.Path }, cancellationToken
        );
        var exe = Path.Combine(output, payload.Required("entry"));
        System.IO.File.Copy(Path.Combine(publish, Path.GetFileName(exe)), exe, true);
        ValidateLauncher(exe, payload.Name == "host" ? Subsystem.WindowsGui : Subsystem.WindowsCui);
        signing.SignAndVerifyFile(exe);

        var files = new Folder(output);
        foreach (var native in new[] {
            "liteparse.mjs", "liteparse.win32-x64-msvc.node", "pdfium.dll",
            "Pe.Browser.Guardian.exe", "Pe.Browser.Guardian.exe.config"
        })
            files.GetFile(native).Exists.ShouldBe(payload.Name == "host", $"Only the host payload must ship {native}.");
        if (payload.Name == "pea") {
            files.GetFile("main.mjs").Exists.ShouldBeTrue("Pea must ship its JS bundle.");
            return;
        }

        signing.SignAndVerifyFile(Path.Combine(output, "Pe.Browser.Guardian.exe"));
        signing.SignAndVerifyFile(Path.Combine(output, "tray", "Pe.Host.Tray.exe"));
        foreach (var path in new[] { "pe-plugin.mjs", "web/client/index.html", "pods/snowdon-ducts/pod.json", "src-manifest.json", "src.tar.gz" })
            files.GetFile(path).Exists.ShouldBeTrue($"Installed Host payload is missing {path}.");
        Directory.Exists(Path.Combine(output, "src")).ShouldBeFalse("Installed Host must ship tracked source as src.tar.gz, not loose src/ files.");
        files.GetFiles(file => file.Extension == ".map").ShouldBeEmpty("Browser maps stay outside the installer payload.");
        var examples = Path.Combine(rootDirectory.Path, ".artifacts", "usage-index", "examples.json");
        if (System.IO.File.Exists(examples))
            System.IO.File.Copy(examples, Path.Combine(output, "examples.json"), true);
        else
            context.Logger.LogWarning("No usage index at {Path}; the installed Host ships without API examples.", examples);
    }

    private static void ValidateLauncher(string path, Subsystem expectedSubsystem) {
        using var stream = System.IO.File.OpenRead(path);
        stream.Length.ShouldBeLessThan(1_000_000L, $"Launcher is too large: {path}");
        using var pe = new PEReader(stream);
        pe.PEHeaders.CoffHeader.Machine.ShouldBe(Machine.Amd64, $"Expected a Windows x64 launcher: {path}");
        var header = pe.PEHeaders.PEHeader ?? throw new InvalidDataException($"Missing PE header: {path}");
        header.Subsystem.ShouldBe(expectedSubsystem, $"Wrong launcher subsystem: {path}");
    }

    private static async Task PublishSpaceRunnerAsync(
        IModuleContext context,
        Folder rootDirectory,
        Payload payload,
        PackageSigningResult signing,
        CancellationToken cancellationToken
    ) {
        var project = Path.Combine(rootDirectory.Path, "dotnet", "Pe.Space.Runner", "Pe.Space.Runner.csproj");
        var output = Path.Combine(rootDirectory.Path, payload.Source);
        if (Directory.Exists(output))
            Directory.Delete(output, recursive: true);
        Directory.CreateDirectory(output);

        await context.Shell.Command.ExecuteCommandLineTool(
            new GenericCommandLineToolOptions("dotnet") {
                Arguments = ["publish", project, "-c", "Release", "-f", "net48", "-o", output]
            },
            new CommandExecutionOptions { WorkingDirectory = rootDirectory.Path },
            cancellationToken
        );

        var entry = payload.Required("entry");
        var files = new Folder(output);
        foreach (var required in new[] {
            entry, entry + ".config", "Pe.Space.Runner.xml",
            "Pe.Space.dll", "Pe.Space.xml",
            "Pe.Shared.RevitData.dll", "Pe.Shared.RevitData.xml",
            "Pe.Shared.Product.dll", "Pe.Shared.Product.xml",
            "Pe.Shared.StorageRuntime.dll", "Pe.Shared.StorageRuntime.xml",
            "Pe.Bcl.Compat.dll", "Newtonsoft.Json.dll"
        }) {
            files.GetFile(required).Exists.ShouldBeTrue(
                $"Space runner net48 publish is missing required file '{required}' in {output}.");
        }

        signing.SignAndVerifyFile(Path.Combine(output, entry));
    }

    private static Task StageT3Async(IModuleContext context, Folder root, Payload payload, CancellationToken cancellationToken) =>
        context.Shell.Command.ExecuteCommandLineTool(
            new GenericCommandLineToolOptions("node") {
                Arguments = ["ts/apps/host/scripts/stage-t3-runtime.mjs", Path.Combine(root.Path, payload.Source)]
            },
            new CommandExecutionOptions { WorkingDirectory = root.Path }, cancellationToken
        );

    private static async Task StageNodeAsync(Folder root, Payload payload, PackageSigningResult signing, CancellationToken cancellationToken) {
        var pin = Regex.Match(System.IO.File.ReadAllText(Path.Combine(root.Path, "mise.toml")),
            @"^node\s*=\s*""([^""]+)""", RegexOptions.Multiline);
        pin.Success.ShouldBeTrue("mise.toml must pin Node to one exact version.");
        var start = new ProcessStartInfo("node") {
            UseShellExecute = false, RedirectStandardOutput = true, CreateNoWindow = true,
            ArgumentList = { "-p", "JSON.stringify([process.version, process.platform, process.arch, process.execPath])" }
        };
        using var node = Process.Start(start) ?? throw new InvalidOperationException("Could not resolve the pinned Node.");
        var output = await node.StandardOutput.ReadToEndAsync(cancellationToken);
        await node.WaitForExitAsync(cancellationToken);
        node.ExitCode.ShouldBe(0, "Could not query the pinned Node.");
        var identity = JsonSerializer.Deserialize<string[]>(output)!;
        identity[..3].ShouldBe(new[] { $"v{pin.Groups[1].Value}", "win32", "x64" }, "Use the mise-pinned Windows x64 Node.");
        var directory = Path.Combine(root.Path, payload.Source);
        Directory.CreateDirectory(directory);
        var runtime = Path.Combine(directory, "node.exe");
        // Node's Authenticode signature covers the exact vendor bytes, including in an unsigned Pe build.
        signing.VerifyVendorFile(identity[3]);
        System.IO.File.Copy(identity[3], runtime, true);
        signing.VerifyVendorFile(runtime);
    }

    private sealed record Payload(string Name, JsonElement Value) {
        public string Source => Required("source");
        public string Required(string property) => Value.TryGetProperty(property, out var value) && value.GetString() is { Length: > 0 } text
            ? text
            : throw new InvalidOperationException($"Payload '{Name}' has no {property} in {SourceManifestFileName}.");
    }

    private static Payload ReadPayload(string manifestPath, string name) {
        using var document = JsonDocument.Parse(System.IO.File.ReadAllText(manifestPath));
        var row = document.RootElement.GetProperty("payloads").EnumerateArray().Single(payload =>
            payload.GetProperty("name").GetString() == name && payload.GetProperty("type").GetString() != "PathShim");
        return new Payload(name, row.Clone());
    }

    /// <summary>
    ///     Resolves a workspace-local tool (for example <c>vp</c>) from <c>ts/node_modules/.bin</c>, so a plain
    ///     shell works without pre-activating that folder on PATH. Falls back to the bare name for PATH lookup.
    /// </summary>
    private static string ResolveTsTool(string root, string tool) {
        var bin = Path.Combine(root, "ts", "node_modules", ".bin");
        string[] candidates = OperatingSystem.IsWindows() ? [$"{tool}.cmd", $"{tool}.exe"] : [tool];
        return candidates.Select(name => Path.Combine(bin, name)).FirstOrDefault(System.IO.File.Exists) ?? tool;
    }

    /// <summary>Runs the payload's manifest build command from the checkout root, where its paths are rooted.</summary>
    private static Task RunPayloadBuildAsync(IModuleContext context, Folder rootDirectory, Payload payload, CancellationToken cancellationToken) {
        // ponytail: space split; the manifest build commands carry no quoted arguments.
        var parts = payload.Required("build").Split(' ', StringSplitOptions.RemoveEmptyEntries);
        return context.Shell.Command.ExecuteCommandLineTool(
            new GenericCommandLineToolOptions(ResolveTsTool(rootDirectory.Path, parts[0])) { Arguments = parts[1..] },
            new CommandExecutionOptions { WorkingDirectory = rootDirectory.Path },
            cancellationToken
        );
    }

}
