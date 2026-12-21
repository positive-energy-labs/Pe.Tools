using System.Diagnostics;
using System.IO.Compression;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using System.Text.Json;
using Pe.Shared.RevitVersions;

static string? Env(string name) => Environment.GetEnvironmentVariable(name);
static JsonElement Read(string path) => JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(path));
static string Text(JsonElement row, string key) => row.GetProperty(key).GetString() ?? throw new InvalidDataException(key);
static string Run(string command, params string[] arguments) {
    using var child = Process.Start(new ProcessStartInfo(command, arguments) { RedirectStandardOutput = true })!;
    var output = child.StandardOutput.ReadToEnd();
    child.WaitForExit();
    if (child.ExitCode != 0) throw new InvalidOperationException($"{command} failed ({child.ExitCode}).");
    return output.Trim();
}

try {
    if (args is ["dev", var file] && Env("PeDistributionBuild") is null && Env("PE_RELEASE_MSI_PATH") is null) {
        // Exercise local signing on a disposable copy. No release graph or SDK receipt.
        var init = JsonSerializer.Deserialize<JsonElement>(Run("dotnet", "tool", "run", "pe-revit", "--", "dev-sign", "init", "--json"));
        var result = init.GetProperty("result");
        PackageSigning.Development(Text(result, "thumbprint"), Text(result, "signToolPath")).SignAndVerifyFile(file);
        return 0;
    }

    if (Env("PeDistributionBuild") != "true" || Env("PeDevSignDisabled") != "true")
        throw new InvalidOperationException("Run the SDK distribution build with development signing disabled.");
    var signing = PackageSigning.Distribution();
    var product = Read("product.payloads.json");
    var apps = product.GetProperty("payloads").EnumerateArray().Where(row => Text(row, "type") == "VersionedApp")
        .ToDictionary(row => Text(row, "name"));
    string Entry(string name) => Path.Combine(Text(apps[name], "source"), Text(apps[name], "entry"));
    IEnumerable<string> Executables(string name) {
        yield return Entry(name);
        if (name == "host") {
            var host = Text(apps[name], "source");
            yield return Path.Combine(host, "Pe.Browser.Guardian.exe");
            yield return Path.Combine(host, "tray", "Pe.Host.Tray.exe");
        }
    }

    if (args is ["payload", var name, ..] && Env("PE_RELEASE_SIGN_MSI") == "1" && Env("PE_RELEASE_MSI_PATH") is null) {
        if (args is ["payload", "runtime", var node]) {
            signing.VerifyVendorFile(node);
            File.Copy(node, Entry(name), overwrite: true);
            signing.VerifyVendorFile(Entry(name));
        } else if (args is ["payload", "host" or "pea" or "space"]) {
            if (name != "space") {
                using var stream = File.OpenRead(Entry(name));
                using var pe = new PEReader(stream);
                var subsystem = name == "host" ? Subsystem.WindowsGui : Subsystem.WindowsCui;
                if (stream.Length >= 1_000_000 || pe.PEHeaders.CoffHeader.Machine != Machine.Amd64
                    || pe.PEHeaders.PEHeader?.Subsystem != subsystem)
                    throw new InvalidDataException($"Invalid x64 launcher for {name}.");
            }
            foreach (var exe in Executables(name)) signing.SignAndVerifyFile(exe);
        } else throw new ArgumentException($"Unknown signing policy for '{name}'.");
        return 0;
    }

    var msi = Env("PE_RELEASE_MSI_PATH");
    var version = Text(product, "version");
    var expected = Path.GetFullPath($".artifacts/out/installers/{Text(product, "product")}-{version}.msi");
    if (args is not ["msi"] || msi is null || !Path.IsPathFullyQualified(msi)
        || !string.Equals(Path.GetFullPath(msi), expected, StringComparison.OrdinalIgnoreCase))
        throw new InvalidOperationException($"Expected the SDK signer callback for '{expected}'.");

    // WiX has finished and the SDK still holds the staged files open. Recheck those bytes.
    var head = Run("git", "rev-parse", "HEAD");
    var host = Text(apps["host"], "source");
    if (Text(Read(Path.Combine(host, "src-manifest.json")), "commit") != head)
        throw new InvalidDataException("Staged host source differs from HEAD.");
    foreach (var app in new[] { "host", "pea", "space" })
        foreach (var exe in Executables(app)) signing.VerifyProductFile(exe);
    signing.VerifyVendorFile(Entry("runtime"));
    VerifyBundle(product, signing, head);
    signing.SignAndVerifyFile(msi);
    using var verified = File.OpenRead(msi);
    Console.WriteLine(Convert.ToHexString(SHA256.HashData(verified)));
    return 0;
} catch (Exception exception) {
    Console.Error.WriteLine(exception.Message);
    return 1;
}

static void VerifyBundle(JsonElement product, PackageSigning signing, string head) {
    var addin = product.GetProperty("payloads").EnumerateArray().Single(row => Text(row, "type") == "VersionedAddin");
    var app = Text(addin, "name");
    var root = Text(addin, "source");
    using var bundle = ZipFile.OpenRead($".artifacts/out/revit-bundles/{app}.bundle.zip");
    foreach (var item in product.GetProperty("years").EnumerateArray()) {
        var year = item.GetString()!;
        var legacy = RevitVersionCatalog.RequireDesktopYear(int.Parse(year)).TargetFramework == "net48";
        var directory = Path.Combine(root, year, app);
        var descriptor = Read(Path.Combine(directory, app + ".runtime.json"));
        if (Text(descriptor, "revitVersion") != year || Text(descriptor, "sourceRevision") != head
            || Text(descriptor, "assembly") != app || Text(descriptor, "product") != Text(product, "product")
            || !string.Equals(Text(descriptor, "workspace"), Directory.GetCurrentDirectory(), StringComparison.OrdinalIgnoreCase)
            || Text(descriptor, "lane") != "Installed" || descriptor.GetProperty("sourceDirty").GetBoolean())
            throw new InvalidDataException($"Stale or foreign Revit {year} payload.");
        foreach (var name in new[] { app + ".dll", "Pe.Revit.Loader.dll", "Pe.Revit.Bridge.dll" }) {
            var path = Path.Combine(directory, name);
            signing.VerifyProductFile(path);
            using var staged = File.OpenRead(path);
            using var pe = new PEReader(staged);
            var metadata = pe.GetMetadataReader();
            var assembly = metadata.GetAssemblyDefinition();
            var references = metadata.AssemblyReferences.Select(r => metadata.GetString(metadata.GetAssemblyReference(r).Name));
            if (metadata.GetString(assembly.Name) + ".dll" != name ||
                references.Contains("mscorlib") != legacy || !references.Contains(legacy ? "mscorlib" : "System.Runtime"))
                throw new InvalidDataException($"Wrong assembly or runtime family for '{path}'.");
            if (name == app + ".dll" && assembly.Version.ToString(3) != Text(product, "version").Split('-', '+')[0])
                throw new InvalidDataException($"Wrong product version for '{path}'.");
            staged.Position = 0;
            using var archived = bundle.Entries.Single(entry => entry.FullName == $"Contents/{year}/{app}/{name}").Open();
            if (!SHA256.HashData(staged).SequenceEqual(SHA256.HashData(archived)))
                throw new InvalidDataException($"Bundle and MSI source disagree for '{path}'.");
        }
    }
}
