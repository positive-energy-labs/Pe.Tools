using System.Diagnostics;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography.Pkcs;
using System.Security.Cryptography.X509Certificates;
using OpenMcdf;

internal sealed class PackageSigning {
    private const string DevelopmentSigningSubject = "Pe.Revit.Sdk Dev Code Signing";
    private const string MsiSignature = "\u0005DigitalSignature";
    private readonly string? _thumbprint;
    private readonly string? _pfx;
    private readonly string? _signTool;
    private readonly bool _development;

    private PackageSigning(string? thumbprint, string? pfx, string? signTool, bool development) {
        _thumbprint = thumbprint;
        _pfx = pfx;
        _signTool = signTool;
        _development = development;
    }

    public string OutputRoot => _development ? ".artifacts/dev-sign/out" : ".artifacts/out";

    public static PackageSigning Resolve() {
        static string? Env(string name) => Environment.GetEnvironmentVariable(name);
        var local = Env("PE_LOCAL_SIGN_THUMBPRINT");
        var thumbprint = Env("PeCodeSignThumbprint");
        var pfx = Env("PeCodeSignPfx");
        var timestamp = Env("PeSignTimestamp");
        var tool = Env("PeSignToolPath");
        if (Env("PeDevSignDisabled") != "true" || Env("PeDistributionBuild") != (local is null ? "true" : "false"))
            throw new InvalidOperationException("Expected SDK release or local development signing context.");
        if (local is not null) {
            if (local.Length != 40 || !local.All(Uri.IsHexDigit) || local != thumbprint || timestamp != "false"
                || !string.IsNullOrEmpty(pfx) || !string.IsNullOrEmpty(Env("PE_CODESIGN_PFX_PASSWORD"))
                || string.IsNullOrEmpty(tool) || !Path.IsPathFullyQualified(tool))
                throw new InvalidOperationException("Expected only the SDK-resolved local signing identity and SignTool.");
            using var dev = FindCertificate(local);
            if (!dev.HasPrivateKey || dev.Subject != "CN=" + DevelopmentSigningSubject || dev.Issuer != dev.Subject)
                throw new InvalidOperationException("Local packaging requires the SDK development certificate.");
            return new(dev.Thumbprint, null, tool, true);
        }
        if (string.IsNullOrWhiteSpace(thumbprint) && string.IsNullOrWhiteSpace(pfx))
            return new(null, null, tool, false);

        if (!string.IsNullOrEmpty(timestamp) && !string.Equals(timestamp, "true", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Distribution signing requires RFC3161 timestamping. PeSignTimestamp=false is development-only.");

        if (!string.IsNullOrWhiteSpace(thumbprint)) {
            using var identity = FindCertificate(thumbprint);
            RejectDevelopmentCertificate(identity);
            return new(identity.Thumbprint, null, tool, false);
        }

        ArgumentException.ThrowIfNullOrWhiteSpace(pfx);
        var path = Path.GetFullPath(pfx);
        using var certificate = X509CertificateLoader.LoadPkcs12FromFile(path, PfxPassword(), X509KeyStorageFlags.EphemeralKeySet);
        RejectDevelopmentCertificate(certificate);
        return new(certificate.Thumbprint, path, tool, false);
    }

    private static string PfxPassword() =>
        Environment.GetEnvironmentVariable("PE_CODESIGN_PFX_PASSWORD") is { Length: > 0 } password
            ? password
            : throw new InvalidOperationException("PE_CODESIGN_PFX_PASSWORD is required with PeCodeSignPfx.");

    private static void RejectDevelopmentCertificate(X509Certificate2 certificate) {
        if (certificate.Subject.Contains(DevelopmentSigningSubject, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Distribution payloads cannot use the SDK development certificate.");
    }

    private static X509Certificate2 FindCertificate(string thumbprint) {
        using var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
        store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
        return store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint, false).SingleOrDefault()
            ?? throw new InvalidOperationException($"Signing certificate '{thumbprint}' was not found in CurrentUser/My.");
    }

    public void SignFile(string path) {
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
    }

    public void VerifyProductFile(string path) {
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
