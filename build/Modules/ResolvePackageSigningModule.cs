using System.Diagnostics;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography.Pkcs;
using OpenMcdf;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using ModularPipelines.Context;
using ModularPipelines.Git.Extensions;
using ModularPipelines.Modules;

namespace Build.Modules;

/// <summary>
///     Resolves signing inputs for locally packaged Revit payloads. Certificate creation and trust
///     remain SDK responsibilities; this module only invokes the pinned SDK CLI and forwards its
///     result to the SDK build targets.
/// </summary>
public sealed class ResolvePackageSigningModule : Module<PackageSigningResult> {
    protected override async Task<PackageSigningResult?> ExecuteAsync(
        IModuleContext context,
        CancellationToken cancellationToken
    ) {
        var configuredThumbprint = Environment.GetEnvironmentVariable("PeCodeSignThumbprint");
        var configuredPfx = Environment.GetEnvironmentVariable("PeCodeSignPfx");
        if (!string.IsNullOrWhiteSpace(configuredThumbprint) || !string.IsNullOrWhiteSpace(configuredPfx)) {
            context.Logger.LogInformation("Using explicitly configured package signing identity.");
            return PackageSigningResult.Configured(configuredThumbprint, configuredPfx);
        }
        if (string.Equals(Environment.GetEnvironmentVariable("PeDistributionBuild"), "true", StringComparison.OrdinalIgnoreCase)) {
            context.Logger.LogInformation("No production signing identity configured; distribution payloads will be unsigned.");
            return PackageSigningResult.Unsigned();
        }

        var rootDirectory = context.Git().RootDirectory.Path;
        await RunDotNetAsync(rootDirectory, ["tool", "restore"], cancellationToken);
        var output = await RunDotNetAsync(
            rootDirectory,
            ["tool", "run", "pe-revit", "--", "dev-sign", "init", "--json"],
            cancellationToken
        );

        using var json = JsonDocument.Parse(output);
        var result = json.RootElement.GetProperty("result");
        var thumbprint = result.GetProperty("thumbprint").GetString();
        var signToolPath = result.GetProperty("signToolPath").GetString();
        if (string.IsNullOrWhiteSpace(thumbprint) || string.IsNullOrWhiteSpace(signToolPath))
            throw new InvalidOperationException("The SDK dev-sign command did not return a thumbprint and signtool path.");

        context.Logger.LogInformation("Using SDK development signing identity {Thumbprint} for local package output.", thumbprint);
        context.Summary.KeyValue("Build", "Package signing", $"SDK dev certificate {thumbprint}");
        return PackageSigningResult.Development(thumbprint, signToolPath);
    }

    private static async Task<string> RunDotNetAsync(
        string workingDirectory,
        IReadOnlyCollection<string> arguments,
        CancellationToken cancellationToken
    ) {
        var startInfo = new ProcessStartInfo("dotnet") {
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };
        foreach (var argument in arguments)
            startInfo.ArgumentList.Add(argument);

        using var process = new Process { StartInfo = startInfo };
        if (!process.Start())
            throw new InvalidOperationException("Failed to start the pinned SDK CLI.");

        var standardOutput = process.StandardOutput.ReadToEndAsync(cancellationToken);
        var standardError = process.StandardError.ReadToEndAsync(cancellationToken);
        await process.WaitForExitAsync(cancellationToken);
        var output = await standardOutput;
        var error = await standardError;
        if (process.ExitCode != 0)
            throw new InvalidOperationException($"dotnet {string.Join(' ', arguments)} failed ({process.ExitCode}): {error.Trim()}");

        return output;
    }
}

public sealed class PackageSigningResult {
    private const string DevelopmentSigningSubject = "Pe.Revit.Sdk Dev Code Signing";
    private const string MsiSignature = "\u0005DigitalSignature";
    private readonly string? _thumbprint;
    private readonly string? _pfx;
    private readonly string? _signTool;
    private readonly bool _development;

    public IReadOnlyCollection<(string Name, string? Value)> BuildProperties { get; }

    private PackageSigningResult(string? thumbprint, string? pfx, string? signTool, bool development) {
        _thumbprint = thumbprint;
        _pfx = pfx;
        _signTool = signTool;
        _development = development;
        // Never import a second identity from the machine. Local dev signing is explicit too.
        BuildProperties = [
            ("PeDevSignDisabled", "true"),
            ("PeCodeSignThumbprint", pfx is null ? thumbprint : null),
            ("PeCodeSignPfx", pfx),
            ("PeSignToolPath", signTool),
            ("PeSignTimestamp", development ? "false" : "true")
        ];
    }

    public static PackageSigningResult Development(string thumbprint, string signToolPath) =>
        new(thumbprint, null, signToolPath, true);

    public static PackageSigningResult Unsigned() => new(null, null, ResolveSignToolPath(), false);

    public static PackageSigningResult Configured(string? thumbprint, string? pfx) {
        var timestamp = Environment.GetEnvironmentVariable("PeSignTimestamp");
        if (!string.IsNullOrEmpty(timestamp) && !string.Equals(timestamp, "true", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Distribution signing requires RFC3161 timestamping. PeSignTimestamp=false is development-only.");

        if (!string.IsNullOrWhiteSpace(thumbprint)) {
            using var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
            store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
            using var identity = store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint, false).SingleOrDefault()
                ?? throw new InvalidOperationException($"Signing certificate '{thumbprint}' was not found in CurrentUser/My.");
            RejectDevelopmentCertificate(identity);
            return new(identity.Thumbprint, null, ResolveSignToolPath(), false);
        }

        ArgumentException.ThrowIfNullOrWhiteSpace(pfx);
        var path = Path.GetFullPath(pfx);
        using var certificate = X509CertificateLoader.LoadPkcs12FromFile(path, PfxPassword(), X509KeyStorageFlags.EphemeralKeySet);
        RejectDevelopmentCertificate(certificate);
        return new(certificate.Thumbprint, path, ResolveSignToolPath(), false);
    }

    private static string PfxPassword() =>
        Environment.GetEnvironmentVariable("PE_CODESIGN_PFX_PASSWORD") is { Length: > 0 } password
            ? password
            : throw new InvalidOperationException("PE_CODESIGN_PFX_PASSWORD is required with PeCodeSignPfx.");

    private static void RejectDevelopmentCertificate(X509Certificate2 certificate) {
        if (certificate.Subject.Contains(DevelopmentSigningSubject, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Distribution payloads cannot use the SDK development certificate.");
    }

    private static string? ResolveSignToolPath() {
        var configured = Environment.GetEnvironmentVariable("PeSignToolPath");
        if (!string.IsNullOrWhiteSpace(configured))
            return Path.GetFullPath(configured);

        var kitsRoot = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            "Windows Kits",
            "10",
            "bin"
        );
        if (Directory.Exists(kitsRoot)) {
            var discovered = Directory.EnumerateDirectories(kitsRoot)
                .OrderByDescending(path => path, StringComparer.OrdinalIgnoreCase)
                .SelectMany(path => new[] {
                    Path.Combine(path, "x64", "signtool.exe"),
                    Path.Combine(path, "x86", "signtool.exe")
                })
                .FirstOrDefault(File.Exists);
            if (discovered != null)
                return discovered;
        }

        var pathDirectories = (Environment.GetEnvironmentVariable("PATH") ?? string.Empty)
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return pathDirectories
            .Select(directory => Path.Combine(directory, "signtool.exe"))
            .FirstOrDefault(File.Exists);
    }

    public void VerifyPublishedAddin(string publishDirectory) {
        foreach (var name in new[] { "Pe.App.dll", "Pe.Revit.Loader.dll", "Pe.Revit.Bridge.dll" })
            VerifyProductFile(Path.Combine(publishDirectory, "Pe.App", name));
    }

    public void SignAndVerifyFile(string path) {
        if (_thumbprint is not null) {
            var args = new List<string> { "sign", "/fd", "SHA256" };
            if (_pfx is null)
                args.AddRange(["/sha1", _thumbprint]);
            else
                args.AddRange(["/f", _pfx, "/p", PfxPassword()]);
            if (!_development)
                args.AddRange(["/tr", Environment.GetEnvironmentVariable("PeSignTimestampUrl") ?? "http://timestamp.digicert.com", "/td", "SHA256"]);
            RunSignTool(path, args);
        }
        VerifyProductFile(path);
    }

    private void VerifyProductFile(string path) {
        if (_thumbprint is not null) {
            VerifySignedFile(path, _thumbprint);
            return;
        }

        if (IsInstaller(path)) {
            using var msi = RootStorage.OpenRead(path);
            if (msi.ContainsEntry(MsiSignature) || msi.ContainsEntry("\u0005MsiDigitalSignatureEx"))
                throw new InvalidOperationException($"Unsigned distribution contains a signed MSI: '{path}'.");
            return;
        }

        using var stream = File.OpenRead(path);
        using var pe = new PEReader(stream);
        var header = pe.PEHeaders.PEHeader ?? throw new InvalidDataException($"Missing PE header: '{path}'.");
        if (header.CertificateTableDirectory.Size != 0 || header.CertificateTableDirectory.RelativeVirtualAddress != 0)
            throw new InvalidOperationException($"Unsigned distribution payload contains an Authenticode certificate table: '{path}'.");
    }

    public void VerifyVendorFile(string path) => VerifySignedFile(path, null);

    private void VerifySignedFile(string path, string? expectedThumbprint) {
        var localDev = _development && expectedThumbprint is not null;
        var args = new List<string> { "verify", "/pa", "/all", "/q" };
        if (!localDev) args.Add("/tw");
        RunSignTool(path, args);

        using var certificate = ReadSigner(path);
        if (!localDev) RejectDevelopmentCertificate(certificate);
        if (expectedThumbprint is not null && !string.Equals(certificate.Thumbprint, expectedThumbprint, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"Packaged file '{path}' was signed by '{certificate.Thumbprint}', expected '{expectedThumbprint}'.");
    }

    private static bool IsInstaller(string path) => Path.GetExtension(path).Equals(".msi", StringComparison.OrdinalIgnoreCase);

    private static X509Certificate2 ReadSigner(string path) {
        if (!IsInstaller(path)) {
#pragma warning disable SYSLIB0057 // Authenticode extraction has no X509CertificateLoader equivalent.
            using var signer = X509Certificate.CreateFromSignedFile(path);
#pragma warning restore SYSLIB0057
            return X509CertificateLoader.LoadCertificate(signer.GetRawCertData());
        }

        // MSI stores its signature in a compound-file stream outside the PE certificate table.
        using var msi = RootStorage.OpenRead(path);
        using var signature = msi.OpenStream(MsiSignature);
        var bytes = new byte[signature.Length];
        signature.ReadExactly(bytes);
        var signed = new SignedCms();
        signed.Decode(bytes);
        return signed.SignerInfos.Cast<SignerInfo>().Single().Certificate
            ?? throw new InvalidDataException($"MSI signer certificate missing: '{path}'.");
    }

    private void RunSignTool(string path, List<string> args) {
        if (!File.Exists(_signTool))
            throw new InvalidOperationException($"PeSignToolPath must identify signtool.exe: '{_signTool}'.");
        args.Add(path);
        var start = new ProcessStartInfo(_signTool, args) {
            UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true
        };
        using var process = Process.Start(start) ?? throw new InvalidOperationException($"Failed to start signtool for '{path}'.");
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        process.WaitForExit();
        // /tw makes a missing timestamp a warning. Require a clean exit for every operation.
        if (process.ExitCode != 0)
            throw new InvalidOperationException($"signtool {args[0]} failed for '{path}' ({process.ExitCode}): {error.Result.Trim()} {output.Result.Trim()}");
    }
}
