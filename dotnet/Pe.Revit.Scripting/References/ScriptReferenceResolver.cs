using NuGet.Frameworks;
using NuGet.Packaging;
using NuGet.Versioning;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;
using System.Text.RegularExpressions;

namespace Pe.Revit.Scripting.References;

public sealed class ScriptReferenceResolver(CsProjReader csProjReader) {
    public ResolvedScriptProject Resolve(string projectContent, string workspaceRoot, string? revitVersion = null) {
        var diagnostics = new List<ScriptDiagnostic>();
        var compile = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var runtime = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        string Expand(string value) => string.IsNullOrWhiteSpace(revitVersion) ? value :
            Regex.Replace(value, @"\$\(Revit(Version|Year)\)", revitVersion!, RegexOptions.IgnoreCase);
        try {
            var project = csProjReader.Read(projectContent, workspaceRoot);
            foreach (var reference in project.References) {
                var hint = Expand(reference.HintPath).Replace('\\', Path.DirectorySeparatorChar);
                var path = Path.GetFullPath(Path.Combine(workspaceRoot, hint));
                if (!File.Exists(path)) {
                    diagnostics.Add(ScriptDiagnosticFactory.Error("resolve", $"Reference hint path not found: {path}", reference.Include));
                    continue;
                }
                compile.Add(path);
                runtime.Add(path);
                diagnostics.Add(ScriptDiagnosticFactory.Info("resolve", $"Resolved reference hint path: {path}", reference.Include));
            }

            foreach (var package in project.PackageReferences) {
                try {
                    var version = Expand(package.Version ?? "");
                    var folder = PackageFolder(package.Include, version);
                    if (version.Length > 0 && !version.Contains('*') && !string.Equals(version, Path.GetFileName(folder), StringComparison.OrdinalIgnoreCase))
                        diagnostics.Add(ScriptDiagnosticFactory.Warning("resolve", $"Package version {version} is not installed. Using {Path.GetFileName(folder)}.", package.Include));
                    var assets = new Assets(folder, project.TargetFramework);
                    var refs = assets.Nearest("ref");
                    var implementations = assets.WindowsRuntime();
                    var lib = refs.Count == 0 || implementations.Count == 0 ? assets.Nearest("lib") : [];
                    if (refs.Count == 0) refs = lib;
                    if (implementations.Count == 0) implementations = lib;
                    if (refs.Count == 0) throw new InvalidDataException("No compatible compile assemblies.");
                    compile.UnionWith(refs);
                    var loaded = implementations.Count == 0;
                    if (loaded) implementations = AlreadyLoaded(refs);
                    if (implementations.Count == 0)
                        throw new InvalidDataException("Found compile assemblies but no compatible runtime assemblies.");
                    runtime.UnionWith(implementations);
                    foreach (var path in refs)
                        diagnostics.Add(ScriptDiagnosticFactory.Info("resolve", $"Resolved package compile assembly: {path}", package.Include));
                    var message = loaded ? "Using already-loaded runtime assembly" : "Resolved package runtime assembly";
                    foreach (var path in implementations)
                        diagnostics.Add(ScriptDiagnosticFactory.Info("resolve", $"{message}: {path}", package.Include));
                } catch (Exception ex) {
                    diagnostics.Add(ScriptDiagnosticFactory.Error("resolve", $"Failed to resolve package '{package.Include}': {ex.Message}", package.Include));
                }
            }
            return new(project.ProjectContent, project.TargetFramework, [.. compile], [.. runtime], project.Usings, diagnostics);
        } catch (Exception ex) {
            diagnostics.Add(ScriptDiagnosticFactory.Error("resolve", $"Project resolution failed: {ex.Message}"));
            return new(projectContent, string.Empty, [], [], [], diagnostics);
        }
    }

    private static string PackageFolder(string name, string version) {
        var root = Environment.GetEnvironmentVariable("NUGET_PACKAGES");
        if (string.IsNullOrWhiteSpace(root))
            root = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".nuget", "packages");
        var directory = Path.Combine(root!, name.ToLowerInvariant());
        if (!Directory.Exists(directory)) throw new DirectoryNotFoundException($"Not installed in the NuGet cache at '{directory}'.");
        // Exact if installed, otherwise the latest cached version. A wildcard always restricts the search.
        var installed = Directory.EnumerateDirectories(directory).ToList();
        var exact = installed.FirstOrDefault(path => string.Equals(Path.GetFileName(path), version, StringComparison.OrdinalIgnoreCase));
        if (exact != null) return exact;
        var pattern = "^" + Regex.Escape(version).Replace("\\*", ".*") + "$";
        return installed
            .Where(path => !version.Contains('*') || Regex.IsMatch(Path.GetFileName(path), pattern, RegexOptions.IgnoreCase))
            .Select(path => (Path: path, Version: NuGetVersion.TryParse(Path.GetFileName(path), out var parsed) ? parsed : null))
            .Where(item => item.Version != null)
            .OrderByDescending(item => item.Version)
            .Select(item => item.Path).FirstOrDefault()
            ?? throw new InvalidDataException($"No installed version matched '{version}'.");
    }

    // One TFM reduction for ref, lib and RID-specific runtime assemblies. A folder reader also
    // handles unpacked local packages without a nuspec. Revit is a Windows x64 process.
    private sealed class Assets {
        private readonly string _root;
        private readonly NuGetFramework _target;
        private readonly string[] _files;

        public Assets(string root, string framework) {
            this._root = root;
            this._target = NuGetFramework.ParseFolder(framework.EndsWith("-windows", StringComparison.OrdinalIgnoreCase)
                ? framework + "7.0" : framework);
            using var reader = new PackageFolderReader(root);
            this._files = reader.GetFiles().Where(file => file.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
                .Select(file => file.Replace('\\', '/')).ToArray();
        }

        public List<string> Nearest(string prefix) {
            var groups = this._files.Where(file => file.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase))
                .Select(file => (File: file, Parts: file.Substring(prefix.Length + 1).Split('/')))
                .Where(asset => asset.Parts.Length <= 2)
                .ToLookup(asset => asset.Parts.Length == 1 ? NuGetFramework.AnyFramework
                    : NuGetFramework.ParseFolder(asset.Parts[0]), asset => asset.File);
            var targets = groups.Select(group => group.Key).Where(tfm => !tfm.IsUnsupported).ToList();
            var nearest = this._target.IsUnsupported
                ? targets.OrderByDescending(tfm => groups[tfm].Count()).FirstOrDefault()
                : new FrameworkReducer().GetNearest(this._target, targets);
            return nearest is null ? [] : groups[nearest].Select(file => Path.GetFullPath(Path.Combine(this._root, file))).ToList();
        }

        public List<string> WindowsRuntime() {
            foreach (var rid in new[] { "win-x64", "win10-x64", "win81-x64", "win8-x64", "win7-x64", "win", "any" }) {
                var assemblies = this.Nearest($"runtimes/{rid}/lib");
                if (assemblies.Count != 0) return assemblies;
            }
            return [];
        }
    }

    private static List<string> AlreadyLoaded(List<string> refs) {
        var names = new HashSet<string>(refs.Select(Path.GetFileNameWithoutExtension)!, StringComparer.OrdinalIgnoreCase);
        return AppDomain.CurrentDomain.GetAssemblies()
            .Where(assembly => !assembly.IsDynamic && names.Contains(assembly.GetName().Name!) && File.Exists(assembly.Location))
            .GroupBy(assembly => assembly.GetName().Name, StringComparer.OrdinalIgnoreCase)
            .Select(group => group.First().Location).ToList();
    }
}
