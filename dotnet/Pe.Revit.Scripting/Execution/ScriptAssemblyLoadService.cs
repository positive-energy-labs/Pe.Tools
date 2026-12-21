using Microsoft.CodeAnalysis;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
#if NET5_0_OR_GREATER
using System.Runtime.Loader;
#endif

namespace Pe.Revit.Scripting.Execution;

internal sealed record RuntimeReferenceScope(
    IReadOnlyList<MetadataReference> MetadataReferences,
    IScriptRuntimeScope ResolverScope
);

internal interface IScriptRuntimeScope : IDisposable {
    Assembly LoadScriptAssembly(byte[] assemblyBytes);
}

public sealed class ScriptAssemblyLoadService {
#if NET5_0_OR_GREATER
    private readonly AssemblyLoadContext _hostLoadContext;

    public ScriptAssemblyLoadService()
        : this(AssemblyLoadContext.GetLoadContext(typeof(ScriptAssemblyLoadService).Assembly) ?? AssemblyLoadContext.Default) { }

    internal ScriptAssemblyLoadService(AssemblyLoadContext hostLoadContext) {
        this._hostLoadContext = hostLoadContext;
    }
#endif

    internal RuntimeReferenceScope CreateScope(
        IReadOnlyList<string> compileReferencePaths,
        IReadOnlyList<string> runtimeReferencePaths,
        string runtimeAssemblyPath,
        List<ScriptDiagnostic> diagnostics
    ) {
        var runtimeDirectory = ResolveDirectory(runtimeAssemblyPath);
        var alreadyLoadedAssemblyNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var runtimeResolutionState = this.BuildRuntimeResolutionState(
            runtimeReferencePaths,
            runtimeAssemblyPath,
            diagnostics,
            alreadyLoadedAssemblyNames
        );
        return new RuntimeReferenceScope(
            this.BuildMetadataReferences(
                compileReferencePaths,
                runtimeReferencePaths,
                runtimeAssemblyPath,
                diagnostics,
                alreadyLoadedAssemblyNames
            ),
            new ResolverSubscription(
                this,
                runtimeResolutionState.AssemblyMap,
                runtimeResolutionState.ProbeDirectories,
                runtimeDirectory
            )
        );
    }

    private RuntimeResolutionState BuildRuntimeResolutionState(
        IReadOnlyList<string> assemblyPaths,
        string runtimeAssemblyPath,
        List<ScriptDiagnostic> diagnostics,
        ISet<string> alreadyLoadedAssemblyNames
    ) {
        var assemblyMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var probeDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var assemblyPath in assemblyPaths) {
            if (!File.Exists(assemblyPath)) {
                diagnostics.Add(ScriptDiagnosticFactory.Error(
                    "resolve",
                    $"Assembly path does not exist: {assemblyPath}"
                ));
                continue;
            }

            this.AddAssemblyPath(assemblyMap, assemblyPath, diagnostics, alreadyLoadedAssemblyNames);
            TryAddProbeDirectory(probeDirectories, assemblyPath);
        }

        TryAddProbeDirectory(probeDirectories, runtimeAssemblyPath);
        return new RuntimeResolutionState(assemblyMap, probeDirectories.ToList());
    }

    private IReadOnlyList<MetadataReference> BuildMetadataReferences(
        IReadOnlyList<string> compileReferencePaths,
        IReadOnlyList<string> runtimeReferencePaths,
        string runtimeAssemblyPath,
        List<ScriptDiagnostic> diagnostics,
        ISet<string> alreadyLoadedAssemblyNames
    ) {
        var referencePaths = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
            TryAddFrameworkAssembly(referencePaths, assembly);

        this.AddAssemblyPath(referencePaths, runtimeAssemblyPath, diagnostics, alreadyLoadedAssemblyNames);

        foreach (var assemblyPath in compileReferencePaths)
            this.AddAssemblyPath(referencePaths, assemblyPath, diagnostics, alreadyLoadedAssemblyNames);

        foreach (var assemblyPath in runtimeReferencePaths)
            this.AddAssemblyPath(referencePaths, assemblyPath, diagnostics, alreadyLoadedAssemblyNames);

        var hostLoadedPaths = new HashSet<string>(
            AppDomain.CurrentDomain.GetAssemblies()
                .Where(assembly =>
                    !assembly.IsDynamic
                    && !string.IsNullOrWhiteSpace(assembly.Location)
                    && this.IsInHostLoadContext(assembly)
                )
                .Select(assembly => assembly.Location),
            StringComparer.OrdinalIgnoreCase
        );
        var metadataReferences = new List<MetadataReference>();
        foreach (var referencePath in referencePaths.Values.Distinct(StringComparer.OrdinalIgnoreCase)) {
            try {
                metadataReferences.Add(hostLoadedPaths.Contains(referencePath)
                    ? MetadataReference.CreateFromFile(referencePath)
                    : MetadataReference.CreateFromImage(File.ReadAllBytes(referencePath), filePath: referencePath));
            } catch (Exception ex) {
                diagnostics.Add(ScriptDiagnosticFactory.Warning(
                    "resolve",
                    $"Could not create metadata reference for '{referencePath}': {ex.Message}"
                ));
            }
        }

        return metadataReferences;
    }

    private static void TryAddFrameworkAssembly(
        IDictionary<string, string> assemblyMap,
        Assembly assembly
    ) {
        if (assembly.IsDynamic)
            return;

        if (string.IsNullOrWhiteSpace(assembly.Location) || !File.Exists(assembly.Location))
            return;

        var assemblyName = assembly.GetName().Name;
        if (string.IsNullOrWhiteSpace(assemblyName) || !IsFrameworkAssemblyName(assemblyName))
            return;

        assemblyMap[assemblyName] = assembly.Location;
    }

    private void AddAssemblyPath(
        IDictionary<string, string> assemblyMap,
        string assemblyPath,
        List<ScriptDiagnostic> diagnostics,
        ISet<string> alreadyLoadedAssemblyNames
    ) {
        if (!File.Exists(assemblyPath))
            return;

        var simpleName = Path.GetFileNameWithoutExtension(assemblyPath);
        if (string.IsNullOrWhiteSpace(simpleName))
            return;

        var alreadyLoaded = this.FindHostLoadedAssembly(simpleName, assemblyPath, requireExistingLocation: true);
        if (alreadyLoaded != null && ShouldUseLoadedCopy(alreadyLoaded, assemblyPath)) {
            assemblyMap[simpleName] = alreadyLoaded.Location;
            if (alreadyLoadedAssemblyNames.Add(simpleName)) {
                diagnostics.Add(IsLoadedCopyStaleVsDisk(alreadyLoaded, assemblyPath)
                    ? ScriptDiagnosticFactory.Warning(
                        "resolve",
                        $"Using already-loaded assembly '{simpleName}' from '{alreadyLoaded.Location}' — "
                        + $"STALE vs disk: '{assemblyPath}' is a different build. This assembly is host-pinned "
                        + "(type identity crosses the script<->host boundary), so the loaded copy runs; "
                        + "restart the Revit session to execute the new build.",
                        simpleName
                    )
                    : ScriptDiagnosticFactory.Info(
                        "resolve",
                        $"Using already-loaded assembly '{simpleName}' from '{alreadyLoaded.Location}'.",
                        simpleName
                    ));
            }
        } else {
            if (alreadyLoaded != null && alreadyLoadedAssemblyNames.Add(simpleName)) {
                diagnostics.Add(ScriptDiagnosticFactory.Info(
                    "resolve",
                    $"Host-loaded '{simpleName}' is a different build than '{assemblyPath}'; the script will use the disk copy (hot reload).",
                    simpleName
                ));
            }
            assemblyMap[simpleName] = assemblyPath;
        }
    }

    private Assembly? FindHostLoadedAssembly(
        string simpleName,
        string? preferredPath,
        bool requireExistingLocation
    ) {
#if NET5_0_OR_GREATER
        var inHost = this.FindMatchingLoaded(this._hostLoadContext.Assemblies, simpleName, preferredPath, requireExistingLocation);
        if (inHost != null)
            return inHost;
#endif
        return this.FindMatchingLoaded(AppDomain.CurrentDomain.GetAssemblies(), simpleName, preferredPath, requireExistingLocation);
    }

    private Assembly? FindMatchingLoaded(
        IEnumerable<Assembly> assemblies,
        string simpleName,
        string? preferredPath,
        bool requireExistingLocation
    ) {
        var loadedCandidates = assemblies
            .Where(assembly => {
                if (assembly.IsDynamic || string.IsNullOrWhiteSpace(assembly.Location))
                    return false;
                if (requireExistingLocation && !File.Exists(assembly.Location))
                    return false;
                var name = assembly.GetName().Name;
                return name != null
                    && name.Equals(simpleName, StringComparison.OrdinalIgnoreCase)
                    && this.IsInHostLoadContext(assembly);
            })
            .ToList();
        return loadedCandidates.FirstOrDefault(a => PathsMatch(a.Location, preferredPath))
               ?? loadedCandidates.FirstOrDefault();
    }

    private bool IsInHostLoadContext(Assembly assembly) {
#if NET5_0_OR_GREATER
        var context = AssemblyLoadContext.GetLoadContext(assembly);
        return context is { IsCollectible: false }
            && (ReferenceEquals(context, this._hostLoadContext) || ReferenceEquals(context, AssemblyLoadContext.Default));
#else
        return true;
#endif
    }

    private Assembly? TryLoadIntoHostContext(string simpleName, string hostSiblingPath) {
        try {
#if NET5_0_OR_GREATER
            if (!ReferenceEquals(this._hostLoadContext, AssemblyLoadContext.Default))
                return this._hostLoadContext.LoadFromAssemblyName(new AssemblyName(simpleName));

            return this._hostLoadContext.LoadFromAssemblyPath(Path.GetFullPath(hostSiblingPath));
#else
            return Assembly.LoadFrom(Path.GetFullPath(hostSiblingPath));
#endif
        } catch {
            return this.FindHostLoadedAssembly(simpleName, hostSiblingPath, requireExistingLocation: false);
        }
    }

    private static string? ResolveDirectory(string? assemblyPath) {
        if (string.IsNullOrWhiteSpace(assemblyPath))
            return null;
        var directory = Path.GetDirectoryName(assemblyPath);
        return !string.IsNullOrWhiteSpace(directory) && Directory.Exists(directory)
            ? Path.GetFullPath(directory)
            : null;
    }

    private static void TryAddProbeDirectory(
        ISet<string> probeDirectories,
        string assemblyPath
    ) {
        var directory = Path.GetDirectoryName(assemblyPath);
        if (!string.IsNullOrWhiteSpace(directory) && Directory.Exists(directory))
            _ = probeDirectories.Add(directory);
    }

    private static readonly string[] HostPinnedAssemblyNames = [
        "Pe.Revit.Scripting",
        "Pe.Shared.Scripting",
        "Pe.Shared.HostContracts"
    ];

    private static bool IsHostPinnedAssemblyName(string assemblyName) =>
        HostPinnedAssemblyNames.Contains(assemblyName, StringComparer.OrdinalIgnoreCase)
        || assemblyName.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase);

    private static bool ShouldUseLoadedCopy(Assembly loadedAssembly, string? diskCandidatePath) {
        var simpleName = loadedAssembly.GetName().Name ?? string.Empty;
        if (IsHostPinnedAssemblyName(simpleName) || IsFrameworkAssemblyName(simpleName))
            return true;

        if (string.IsNullOrWhiteSpace(diskCandidatePath) || !File.Exists(diskCandidatePath))
            return true;

        // FOOTGUN: A rebuild can replace a loaded DLL by rename. The same path can now identify different assembly bytes.
        var diskMvid = TryReadDiskMvid(diskCandidatePath);
        return diskMvid == null || diskMvid.Value == loadedAssembly.ManifestModule.ModuleVersionId;
    }

    private static bool IsLoadedCopyStaleVsDisk(Assembly loadedAssembly, string? diskCandidatePath) {
        if (string.IsNullOrWhiteSpace(diskCandidatePath) || !File.Exists(diskCandidatePath))
            return false;
        var diskMvid = TryReadDiskMvid(diskCandidatePath);
        return diskMvid != null && diskMvid.Value != loadedAssembly.ManifestModule.ModuleVersionId;
    }

    private static Guid? TryReadDiskMvid(string assemblyPath) {
        try {
            using var stream = File.OpenRead(assemblyPath);
            using var peReader = new PEReader(stream);
            var metadataReader = peReader.GetMetadataReader();
            return metadataReader.GetGuid(metadataReader.GetModuleDefinition().Mvid);
        } catch {
            return null;
        }
    }

    private static bool PathsMatch(string? left, string? right) {
        if (string.IsNullOrWhiteSpace(left) || string.IsNullOrWhiteSpace(right))
            return false;
        try {
            return string.Equals(Path.GetFullPath(left), Path.GetFullPath(right), StringComparison.OrdinalIgnoreCase);
        } catch {
            return false;
        }
    }

    private static bool IsFrameworkAssemblyName(string assemblyName) =>
        assemblyName.StartsWith("System", StringComparison.OrdinalIgnoreCase)
        || assemblyName.StartsWith("Microsoft", StringComparison.OrdinalIgnoreCase)
        || assemblyName.StartsWith("mscorlib", StringComparison.OrdinalIgnoreCase)
        || assemblyName.StartsWith("netstandard", StringComparison.OrdinalIgnoreCase)
        || assemblyName.StartsWith("WindowsBase", StringComparison.OrdinalIgnoreCase)
        || assemblyName.StartsWith("PresentationCore", StringComparison.OrdinalIgnoreCase)
        || assemblyName.StartsWith("PresentationFramework", StringComparison.OrdinalIgnoreCase);

    private sealed class ResolverSubscription : IScriptRuntimeScope {
#if !NET5_0_OR_GREATER
        private readonly ResolveEventHandler _appDomainHandler;
#endif
        private readonly ScriptAssemblyLoadService _service;
        private readonly IReadOnlyDictionary<string, string> _assemblyMap;
        private readonly string? _runtimeDirectory;
#if NET5_0_OR_GREATER
        private readonly ScriptLoadContext _scriptLoadContext;
#endif
        private readonly IReadOnlyList<string> _probeDirectories;
        private readonly Dictionary<string, Assembly> _scopeLoadedAssemblies = new(StringComparer.OrdinalIgnoreCase);
        private bool _disposed;

        public ResolverSubscription(
            ScriptAssemblyLoadService service,
            IReadOnlyDictionary<string, string> assemblyMap,
            IReadOnlyList<string> probeDirectories,
            string? runtimeDirectory
        ) {
            this._service = service;
            this._assemblyMap = assemblyMap;
            this._probeDirectories = probeDirectories;
            this._runtimeDirectory = runtimeDirectory;
#if NET5_0_OR_GREATER
            this._scriptLoadContext = new ScriptLoadContext(this);
#else
            this._appDomainHandler = this.OnAssemblyResolve;
            AppDomain.CurrentDomain.AssemblyResolve += this._appDomainHandler;
#endif
        }

        public Assembly LoadScriptAssembly(byte[] assemblyBytes) {
#if NET5_0_OR_GREATER
            return this._scriptLoadContext.LoadFromStream(new MemoryStream(assemblyBytes));
#else
            return Assembly.Load(assemblyBytes);
#endif
        }

#if NET5_0_OR_GREATER
        private sealed class ScriptLoadContext(ResolverSubscription owner)
            : AssemblyLoadContext($"PeScript-{Guid.NewGuid():N}", isCollectible: true) {
            protected override Assembly? Load(AssemblyName assemblyName) => owner.Resolve(assemblyName);
        }
#endif

        public void Dispose() {
            if (this._disposed)
                return;

            this._disposed = true;
#if NET5_0_OR_GREATER
            this._scriptLoadContext.Unload();
#else
            AppDomain.CurrentDomain.AssemblyResolve -= this._appDomainHandler;
#endif
        }

#if !NET5_0_OR_GREATER
        private Assembly? OnAssemblyResolve(object? sender, ResolveEventArgs args) =>
            this.Resolve(new AssemblyName(args.Name));
#endif

        private Assembly? Resolve(AssemblyName assemblyName) {
            var simpleName = assemblyName.Name;
            if (string.IsNullOrWhiteSpace(simpleName))
                return null;

            if (this._scopeLoadedAssemblies.TryGetValue(simpleName, out var scopeLoaded))
                return scopeLoaded;

            if (!this._assemblyMap.TryGetValue(simpleName, out var assemblyPath))
                assemblyPath = this.FindProbeAssemblyPath(simpleName);

            var alreadyLoaded = this._service.FindHostLoadedAssembly(simpleName, assemblyPath, requireExistingLocation: false);

            if (alreadyLoaded == null) {
                var hostSiblingPath = this.FindHostPayloadAssemblyPath(simpleName);
                if (hostSiblingPath != null)
                    alreadyLoaded = this._service.TryLoadIntoHostContext(simpleName, hostSiblingPath);
            }

            if (alreadyLoaded != null && ShouldUseLoadedCopy(alreadyLoaded, assemblyPath))
                return alreadyLoaded;

            if (string.IsNullOrWhiteSpace(assemblyPath) || !File.Exists(assemblyPath))
                return null;

            try {
#if NET5_0_OR_GREATER
                var loaded = this._scriptLoadContext.LoadFromStream(
                    new MemoryStream(File.ReadAllBytes(assemblyPath)));
#else
                var loaded = Assembly.Load(File.ReadAllBytes(assemblyPath));
#endif
                this._scopeLoadedAssemblies[simpleName] = loaded;
                return loaded;
            } catch {
                return null;
            }
        }

        private string? FindHostPayloadAssemblyPath(string simpleName) {
            if (string.IsNullOrWhiteSpace(this._runtimeDirectory))
                return null;
            var candidatePath = Path.Combine(this._runtimeDirectory, simpleName + ".dll");
            return File.Exists(candidatePath) ? candidatePath : null;
        }

        private string? FindProbeAssemblyPath(string simpleName) {
            foreach (var directory in this._probeDirectories) {
                var candidatePath = Path.Combine(directory, simpleName + ".dll");
                if (File.Exists(candidatePath))
                    return candidatePath;
            }

            return null;
        }
    }

    private sealed record RuntimeResolutionState(
        IReadOnlyDictionary<string, string> AssemblyMap,
        IReadOnlyList<string> ProbeDirectories
    );
}
