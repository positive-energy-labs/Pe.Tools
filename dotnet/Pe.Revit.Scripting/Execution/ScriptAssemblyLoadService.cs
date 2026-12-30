using Microsoft.CodeAnalysis;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;
using System.Collections.Concurrent;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
#if NET5_0_OR_GREATER
using System.Runtime.Loader;
#endif

namespace Pe.Revit.Scripting.Execution;

internal sealed record ContextDescriptor(
    string Role,
    string Name,
    bool IsCollectible,
    int AssemblyCount
);

internal sealed record MetadataRefCacheStats(
    int TotalRefs,
    int CacheHits,
    int CacheMisses,
    string Fingerprint,
    string ThreeContextKey,
    IReadOnlyList<ContextDescriptor> Contexts
);

internal sealed record RuntimeReferenceScope(
    IReadOnlyList<MetadataReference> MetadataReferences,
    IScriptRuntimeScope ResolverScope,
    MetadataRefCacheStats? CacheStats = null
);

internal interface IScriptRuntimeScope : IDisposable {
    Assembly LoadScriptAssembly(byte[] assemblyBytes);
}

public sealed class ScriptAssemblyLoadService {
    private sealed record CachedMetadataRefEntry(
        DateTime LastWriteTimeUtc,
        long FileLength,
        bool MemoryMapped,
        Guid? Mvid,
        MetadataReference Reference
    );

    private sealed record CachedScopePlan(
        string ThreeContextKey,
        IReadOnlyList<ContextDescriptor> Contexts,
        IReadOnlyDictionary<string, string> RuntimeMap,
        IReadOnlyList<string> Directories,
        string? RuntimeDirectory,
        IReadOnlyList<MetadataReference> MetadataReferences,
        IReadOnlyList<(string Path, DateTime LastWriteUtc, long Length)> WatchedNonFrameworkFiles,
        string Fingerprint
    );

    private static readonly ConcurrentDictionary<string, CachedMetadataRefEntry> MetadataRefCache =
        new(StringComparer.OrdinalIgnoreCase);

    private static readonly ConcurrentDictionary<string, CachedScopePlan> ScopePlanCache =
        new(StringComparer.OrdinalIgnoreCase);

    private static readonly object ActiveScopesGate = new();
    private static readonly List<WeakReference<ResolverSubscription>> ActiveScopes = new();
    private static readonly List<Action> UnloadCallbacks = new();

    internal static void RegisterUnloadCallback(Action callback) {
        lock (ActiveScopesGate) {
            if (!UnloadCallbacks.Contains(callback))
                UnloadCallbacks.Add(callback);
        }
    }

    public static void ClearCaches() {
        MetadataRefCache.Clear();
        ScopePlanCache.Clear();
        List<Action> callbacks;
        lock (ActiveScopesGate)
            callbacks = [.. UnloadCallbacks];
        foreach (var callback in callbacks) {
            try { callback(); } catch { }
        }
    }

    public static void UnloadAll() {
        List<ResolverSubscription> live;
        List<Action> callbacks;
        lock (ActiveScopesGate) {
            live = new List<ResolverSubscription>(ActiveScopes.Count);
            foreach (var weak in ActiveScopes) {
                if (weak.TryGetTarget(out var scope))
                    live.Add(scope);
            }
            ActiveScopes.Clear();
            callbacks = [.. UnloadCallbacks];
        }
        MetadataRefCache.Clear();
        ScopePlanCache.Clear();
        foreach (var callback in callbacks) {
            try { callback(); } catch { }
        }
        foreach (var scope in live) {
            try { scope.Dispose(); } catch { }
        }
    }

#if NET5_0_OR_GREATER
    private readonly AssemblyLoadContext _hostLoadContext;

    public ScriptAssemblyLoadService()
        : this(AssemblyLoadContext.GetLoadContext(typeof(ScriptAssemblyLoadService).Assembly) ?? AssemblyLoadContext.Default) { }

    internal ScriptAssemblyLoadService(AssemblyLoadContext hostLoadContext) {
        this._hostLoadContext = hostLoadContext;
    }
#endif

    internal (string Key, IReadOnlyList<ContextDescriptor> Contexts) SnapshotThreeContexts() {
#if NET5_0_OR_GREATER
        var descriptors = new List<ContextDescriptor>(4);
        var builder = new StringBuilder(256);

        AppendContextKey(builder, descriptors, "default", AssemblyLoadContext.Default);
        foreach (var isolated in this.GetPeToolsIsolatedContexts()
                     .OrderBy(c => c.Name ?? string.Empty, StringComparer.Ordinal))
            AppendContextKey(builder, descriptors, "isolated", isolated);
        if (!ReferenceEquals(this._hostLoadContext, AssemblyLoadContext.Default))
            AppendContextKey(builder, descriptors, this._hostLoadContext.IsCollectible ? "generation" : "host-payload", this._hostLoadContext);

        return (ComputeSha256Hex(builder.ToString()), descriptors);
#else
        var assemblies = AppDomain.CurrentDomain.GetAssemblies()
            .Where(a => !a.IsDynamic && !(a.GetName().Name?.StartsWith("PeScript_", StringComparison.Ordinal) ?? false))
            .Select(a => $"{a.GetName().Name}:{a.ManifestModule.ModuleVersionId:N}")
            .OrderBy(s => s, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var key = ComputeSha256Hex($"net48|{string.Join("|", assemblies)}");
        return (key, [new ContextDescriptor("appdomain", "AppDomain.CurrentDomain", false, assemblies.Count)]);
#endif
    }

    internal RuntimeReferenceScope CreateScope(
        IReadOnlyList<string> compileReferencePaths,
        IReadOnlyList<string> runtimeReferencePaths,
        string runtimeAssemblyPath,
        List<ScriptDiagnostic> diagnostics,
        bool useCache = false
    ) {
        var (threeContextKey, contexts) = this.SnapshotThreeContexts();
        string? scopePlanKey = null;
        if (useCache) {
            scopePlanKey = string.Join("|", [
                threeContextKey,
                runtimeAssemblyPath,
                "C:", .. compileReferencePaths,
                "R:", .. runtimeReferencePaths
            ]);
            if (ScopePlanCache.TryGetValue(scopePlanKey, out var cachedPlan)
                && IsScopePlanFresh(cachedPlan, threeContextKey)) {
                var cachedSub = new ResolverSubscription(
                    this,
                    cachedPlan.RuntimeMap,
                    cachedPlan.Directories,
                    cachedPlan.RuntimeDirectory
                );
                lock (ActiveScopesGate) {
                    ActiveScopes.RemoveAll(weak => !weak.TryGetTarget(out _));
                    ActiveScopes.Add(new WeakReference<ResolverSubscription>(cachedSub));
                }
                var cachedStats = new MetadataRefCacheStats(
                    cachedPlan.MetadataReferences.Count,
                    cachedPlan.MetadataReferences.Count,
                    0,
                    cachedPlan.Fingerprint,
                    threeContextKey,
                    contexts
                );
                return new RuntimeReferenceScope(cachedPlan.MetadataReferences, cachedSub, cachedStats);
            }
        }

        var runtimeDirectory = ResolveDirectory(runtimeAssemblyPath);
        var staleAssemblyNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var runtimeMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in runtimeReferencePaths) {
            if (File.Exists(path)) this.AddAssemblyPath(runtimeMap, path, diagnostics, staleAssemblyNames, useCache);
            else diagnostics.Add(ScriptDiagnosticFactory.Error("resolve", $"Assembly path does not exist: {path}"));
        }
        var directories = runtimeReferencePaths.Append(runtimeAssemblyPath).Select(ResolveDirectory)
            .OfType<string>().Distinct(StringComparer.OrdinalIgnoreCase).ToList();

        var hostAssemblies = this.EnumerateThreeContextAssemblies();
        var referencePaths = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var assembly in hostAssemblies)
            TryAddFrameworkAssembly(referencePaths, assembly);

        this.AddAssemblyPath(referencePaths, runtimeAssemblyPath, diagnostics, staleAssemblyNames, useCache);

        foreach (var assemblyPath in compileReferencePaths)
            this.AddAssemblyPath(referencePaths, assemblyPath, diagnostics, staleAssemblyNames, useCache);

        foreach (var pair in runtimeMap) referencePaths[pair.Key] = pair.Value;

        var nonCollectibleHostPaths = new HashSet<string>(
            hostAssemblies
                .Where(assembly =>
                    !assembly.IsDynamic
                    && !string.IsNullOrWhiteSpace(assembly.Location)
                    && this.IsInNonCollectibleHostContext(assembly)
                )
                .Select(assembly => assembly.Location),
            StringComparer.OrdinalIgnoreCase
        );
        var metadataReferences = new List<MetadataReference>();
        var cacheHits = 0;
        var cacheMisses = 0;
        var fingerprintParts = new List<string>();
        var watchedNonFramework = new List<(string Path, DateTime LastWriteUtc, long Length)>();
        foreach (var referencePath in referencePaths.Values.Distinct(StringComparer.OrdinalIgnoreCase)) {
            try {
                var canMemoryMap = nonCollectibleHostPaths.Contains(referencePath);
                if (useCache) {
                    var (reference, fingerprintPart, hit, lastWriteUtc, length) =
                        GetOrCreateCachedReference(referencePath, canMemoryMap);
                    metadataReferences.Add(reference);
                    fingerprintParts.Add(fingerprintPart);
                    var simpleName = Path.GetFileNameWithoutExtension(referencePath);
                    if (!IsFrameworkAssemblyName(simpleName) && !simpleName.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase))
                        watchedNonFramework.Add((Path.GetFullPath(referencePath), lastWriteUtc, length));
                    if (hit) cacheHits++;
                    else cacheMisses++;
                } else {
                    metadataReferences.Add(canMemoryMap
                        ? MetadataReference.CreateFromFile(referencePath)
                        : MetadataReference.CreateFromImage(File.ReadAllBytes(referencePath), filePath: referencePath));
                    cacheMisses++;
                }
            } catch (Exception ex) {
                diagnostics.Add(ScriptDiagnosticFactory.Warning(
                    "resolve",
                    $"Could not create metadata reference for '{referencePath}': {ex.Message}"
                ));
            }
        }

        var subscription = new ResolverSubscription(this, runtimeMap, directories, runtimeDirectory);
        lock (ActiveScopesGate) {
            ActiveScopes.RemoveAll(weak => !weak.TryGetTarget(out _));
            ActiveScopes.Add(new WeakReference<ResolverSubscription>(subscription));
        }
        fingerprintParts.Sort(StringComparer.OrdinalIgnoreCase);
        var fingerprint = ComputeSha256Hex($"{threeContextKey}|{string.Join("|", fingerprintParts)}");
        if (useCache && scopePlanKey is not null && !diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error)) {
            ScopePlanCache[scopePlanKey] = new CachedScopePlan(
                threeContextKey,
                contexts,
                runtimeMap,
                directories,
                runtimeDirectory,
                metadataReferences,
                watchedNonFramework,
                fingerprint
            );
        }
        var stats = new MetadataRefCacheStats(
            metadataReferences.Count,
            cacheHits,
            cacheMisses,
            fingerprint,
            threeContextKey,
            contexts
        );
        return new RuntimeReferenceScope(metadataReferences, subscription, stats);
    }

    private static bool IsScopePlanFresh(CachedScopePlan plan, string currentThreeContextKey) {
        if (!string.Equals(plan.ThreeContextKey, currentThreeContextKey, StringComparison.Ordinal))
            return false;
        foreach (var (path, lastWriteUtc, length) in plan.WatchedNonFrameworkFiles) {
            try {
                var info = new FileInfo(path);
                if (!info.Exists || info.LastWriteTimeUtc != lastWriteUtc || info.Length != length)
                    return false;
            } catch {
                return false;
            }
        }
        return true;
    }

    private static (MetadataReference Reference, string Fingerprint, bool Hit, DateTime LastWriteUtc, long Length) GetOrCreateCachedReference(
        string referencePath,
        bool canMemoryMap
    ) {
        var fullPath = Path.GetFullPath(referencePath);
        var info = new FileInfo(fullPath);
        var lastWriteUtc = info.LastWriteTimeUtc;
        var length = info.Length;
        if (MetadataRefCache.TryGetValue(fullPath, out var existing)
            && existing.LastWriteTimeUtc == lastWriteUtc
            && existing.FileLength == length
            && existing.MemoryMapped == canMemoryMap) {
            return (existing.Reference, $"{fullPath}:{existing.Mvid?.ToString("N") ?? lastWriteUtc.Ticks.ToString()}", true, lastWriteUtc, length);
        }

        var mvid = TryReadDiskMvid(fullPath);
        var reference = canMemoryMap
            ? MetadataReference.CreateFromFile(fullPath)
            : MetadataReference.CreateFromImage(File.ReadAllBytes(fullPath), filePath: fullPath);
        var created = new CachedMetadataRefEntry(lastWriteUtc, length, canMemoryMap, mvid, reference);
        MetadataRefCache[fullPath] = created;
        return (reference, $"{fullPath}:{mvid?.ToString("N") ?? lastWriteUtc.Ticks.ToString()}", false, lastWriteUtc, length);
    }

    private static Guid? TryReadDiskMvidCached(string assemblyPath, bool useCache) {
        if (!useCache)
            return TryReadDiskMvid(assemblyPath);
        try {
            var fullPath = Path.GetFullPath(assemblyPath);
            var info = new FileInfo(fullPath);
            if (MetadataRefCache.TryGetValue(fullPath, out var existing)
                && existing.LastWriteTimeUtc == info.LastWriteTimeUtc
                && existing.FileLength == info.Length) {
                return existing.Mvid;
            }
        } catch {
        }
        return TryReadDiskMvid(assemblyPath);
    }

#if NET5_0_OR_GREATER
    private static void AppendContextKey(
        StringBuilder builder,
        List<ContextDescriptor> descriptors,
        string role,
        AssemblyLoadContext context
    ) {
        var entries = new List<string>();
        foreach (var assembly in context.Assemblies) {
            if (assembly.IsDynamic)
                continue;
            var name = assembly.GetName().Name ?? string.Empty;
            entries.Add($"{name}:{assembly.ManifestModule.ModuleVersionId:N}");
        }
        entries.Sort(StringComparer.OrdinalIgnoreCase);
        descriptors.Add(new ContextDescriptor(role, context.Name ?? "(unnamed)", context.IsCollectible, entries.Count));
        _ = builder.Append(role)
            .Append('|').Append(context.Name ?? string.Empty)
            .Append('|').Append(context.IsCollectible ? '1' : '0')
            .Append('|').Append(RuntimeHelpers.GetHashCode(context))
            .Append('|').Append(entries.Count)
            .Append('|').AppendJoin(',', entries)
            .Append('\n');
    }

    private IEnumerable<AssemblyLoadContext> GetPeToolsIsolatedContexts() {
        foreach (var context in AssemblyLoadContext.All) {
            if (context.IsCollectible
                || ReferenceEquals(context, AssemblyLoadContext.Default)
                || ReferenceEquals(context, this._hostLoadContext))
                continue;
            if (IsPeToolsIsolatedContext(context))
                yield return context;
        }
    }

    private static bool IsPeToolsIsolatedContext(AssemblyLoadContext context) {
        if (context.IsCollectible)
            return false;
        var name = context.Name ?? string.Empty;
        if (name.Contains("PeTools", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Pe.Tools", StringComparison.OrdinalIgnoreCase)
            || name.Contains("PeSdk", StringComparison.OrdinalIgnoreCase)
            || name.Contains("pe-payload", StringComparison.OrdinalIgnoreCase))
            return true;
        foreach (var assembly in context.Assemblies) {
            if (assembly.IsDynamic)
                continue;
            var simpleName = assembly.GetName().Name;
            if (simpleName is null)
                continue;
            if (simpleName.Equals("Pe.App", StringComparison.OrdinalIgnoreCase)
                || simpleName.StartsWith("Pe.App.", StringComparison.OrdinalIgnoreCase)
                || simpleName.StartsWith("Pe.Shared.", StringComparison.OrdinalIgnoreCase)
                || simpleName.StartsWith("PeSdk", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }
#endif

    private List<Assembly> EnumerateThreeContextAssemblies() {
#if NET5_0_OR_GREATER
        var list = new List<Assembly>();
        list.AddRange(this._hostLoadContext.Assemblies);
        foreach (var isolated in this.GetPeToolsIsolatedContexts())
            list.AddRange(isolated.Assemblies);
        if (!ReferenceEquals(this._hostLoadContext, AssemblyLoadContext.Default))
            list.AddRange(AssemblyLoadContext.Default.Assemblies);
        return list;
#else
        return [.. AppDomain.CurrentDomain.GetAssemblies()];
#endif
    }

    private bool IsInNonCollectibleHostContext(Assembly assembly) {
#if NET5_0_OR_GREATER
        var context = AssemblyLoadContext.GetLoadContext(assembly);
        if (context is null || context.IsCollectible)
            return false;
        return ReferenceEquals(context, AssemblyLoadContext.Default)
            || ReferenceEquals(context, this._hostLoadContext)
            || IsPeToolsIsolatedContext(context);
#else
        return true;
#endif
    }

    private static string ComputeSha256Hex(string value) {
        using var sha = SHA256.Create();
        var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
        var sb = new StringBuilder(bytes.Length * 2);
        foreach (var b in bytes)
            _ = sb.Append(b.ToString("x2"));
        return sb.ToString();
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
        ISet<string> staleAssemblyNames,
        bool useCache = false
    ) {
        if (!File.Exists(assemblyPath))
            return;

        var simpleName = Path.GetFileNameWithoutExtension(assemblyPath);
        if (string.IsNullOrWhiteSpace(simpleName))
            return;

        var alreadyLoaded = this.FindHostLoadedAssembly(simpleName, assemblyPath, requireExistingLocation: true);
        if (alreadyLoaded != null && ShouldUseLoadedCopy(alreadyLoaded, assemblyPath, useCache)) {
            assemblyMap[simpleName] = alreadyLoaded.Location;
            if (IsLoadedCopyStaleVsDisk(alreadyLoaded, assemblyPath, useCache) && staleAssemblyNames.Add(simpleName))
                diagnostics.Add(ScriptDiagnosticFactory.Warning(
                    "resolve",
                    $"Using already-loaded assembly '{simpleName}' from '{alreadyLoaded.Location}' — "
                    + $"STALE vs disk: '{assemblyPath}' is a different build. This assembly is host-pinned "
                    + "(type identity crosses the script<->host boundary), so the loaded copy runs; "
                    + "to run the new build, the person must save their work and restart Revit.",
                    simpleName
                ));
        } else {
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
        foreach (var isolated in this.GetPeToolsIsolatedContexts()) {
            var inIsolated = this.FindMatchingLoaded(isolated.Assemblies, simpleName, preferredPath, requireExistingLocation);
            if (inIsolated != null)
                return inIsolated;
        }
        if (!ReferenceEquals(this._hostLoadContext, AssemblyLoadContext.Default)) {
            var inDefault = this.FindMatchingLoaded(AssemblyLoadContext.Default.Assemblies, simpleName, preferredPath, requireExistingLocation);
            if (inDefault != null)
                return inDefault;
        }
        return null;
#else
        return this.FindMatchingLoaded(AppDomain.CurrentDomain.GetAssemblies(), simpleName, preferredPath, requireExistingLocation);
#endif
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
        if (context is null)
            return false;
        return ReferenceEquals(context, this._hostLoadContext)
            || ReferenceEquals(context, AssemblyLoadContext.Default)
            || IsPeToolsIsolatedContext(context);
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

    private static readonly string[] HostPinnedAssemblyNames = [
        "Pe.Revit.Scripting",
        "Pe.Shared.Scripting",
        "Pe.Shared.HostContracts"
    ];

    private static bool IsHostPinnedAssemblyName(string assemblyName) =>
        HostPinnedAssemblyNames.Contains(assemblyName, StringComparer.OrdinalIgnoreCase)
        || assemblyName.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase);

    private static bool ShouldUseLoadedCopy(Assembly loadedAssembly, string? diskCandidatePath, bool useCache = false) {
        var simpleName = loadedAssembly.GetName().Name ?? string.Empty;
        if (IsHostPinnedAssemblyName(simpleName) || IsFrameworkAssemblyName(simpleName))
            return true;

        if (string.IsNullOrWhiteSpace(diskCandidatePath) || !File.Exists(diskCandidatePath))
            return true;

        // FOOTGUN: A rebuild can replace a loaded DLL by rename. The same path can now identify different assembly bytes.
        var diskMvid = TryReadDiskMvidCached(diskCandidatePath!, useCache);
        return diskMvid == null || diskMvid.Value == loadedAssembly.ManifestModule.ModuleVersionId;
    }

    private static bool IsLoadedCopyStaleVsDisk(Assembly loadedAssembly, string? diskCandidatePath, bool useCache = false) {
        if (string.IsNullOrWhiteSpace(diskCandidatePath) || !File.Exists(diskCandidatePath))
            return false;
        var diskMvid = TryReadDiskMvidCached(diskCandidatePath!, useCache);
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
}
