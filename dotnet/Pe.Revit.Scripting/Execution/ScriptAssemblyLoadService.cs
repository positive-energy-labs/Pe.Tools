using Microsoft.CodeAnalysis;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;
using System.Collections.Concurrent;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
#if NET5_0_OR_GREATER
using System.Runtime.Loader;
#endif

namespace Pe.Revit.Scripting.Execution;

internal sealed record RuntimeReferenceScope(
    IReadOnlyList<MetadataReference> MetadataReferences,
    IScriptRuntimeScope ResolverScope,
    string? Fingerprint = null
);

internal interface IScriptRuntimeScope : IDisposable {
    Assembly LoadScriptAssembly(byte[] assemblyBytes);
}

public sealed class ScriptAssemblyLoadService {
    private static void PreferFrameworkTypes(List<MetadataReference> references) {
        var runtime = Path.GetDirectoryName(typeof(object).Assembly.Location);
        var framework = new HashSet<(string Namespace, string Name)>();
        var candidates = references
            .Select((reference, index) => (Reference: reference, Index: index,
                Framework: reference is PortableExecutableReference pe &&
                    string.Equals(Path.GetDirectoryName(pe.FilePath), runtime, StringComparison.OrdinalIgnoreCase)))
            .OrderByDescending(item => item.Framework);
        foreach (var (candidate, index, isFramework) in candidates) {
            if (candidate is not PortableExecutableReference { FilePath: { } path } reference) continue;
            using var metadata = ReadMetadata(reference);
            if (metadata is not AssemblyMetadata assembly) continue;
            var reader = assembly.GetModules()[0].GetMetadataReader();
            List<int>? conflicts = null;
            foreach (var handle in reader.TypeDefinitions) {
                var definition = reader.GetTypeDefinition(handle);
                if ((definition.Attributes & TypeAttributes.VisibilityMask) != TypeAttributes.Public) continue;
                var type = (reader.GetString(definition.Namespace), reader.GetString(definition.Name));
                if (isFramework) framework.Add(type);
                else if (framework.Contains(type)) (conflicts ??= []).Add(MetadataTokens.GetRowNumber(handle));
            }
            if (conflicts == null) continue;
            var image = File.ReadAllBytes(path);
            using var pe = new PEReader(new MemoryStream(image));
            var current = pe.GetMetadataReader();
            if (current.GetGuid(current.GetModuleDefinition().Mvid) != reader.GetGuid(reader.GetModuleDefinition().Mvid))
                throw new IOException($"Script reference changed while resolving types: {path}");
            var table = pe.PEHeaders.MetadataStartOffset + reader.GetTableMetadataOffset(TableIndex.TypeDef);
            var stride = reader.GetTableRowSize(TableIndex.TypeDef);
            foreach (var row in conflicts)
                image[table + (row - 1) * stride] &= unchecked((byte)~TypeAttributes.Public);
            references[index] = MetadataReference.CreateFromImage(image, filePath: path);
        }
    }

    private static Metadata? ReadMetadata(PortableExecutableReference reference) {
        try { return reference.GetMetadata(); }
        catch (Exception ex) when (ex is BadImageFormatException or IOException) { return null; }
    }

    private sealed record CachedRef(DateTime LastWriteUtc, long Length, bool MemoryMapped, Guid? Mvid, MetadataReference Ref);
    private sealed record CachedPlan(string ContextKey, IReadOnlyDictionary<string, string> RuntimeMap, IReadOnlyList<string> Dirs, string? RuntimeDir, IReadOnlyList<MetadataReference> Refs, IReadOnlyList<(string Path, DateTime WriteUtc, long Length)> Watched, string Fingerprint);

    private static readonly ConcurrentDictionary<string, CachedRef> RefCache = new(StringComparer.OrdinalIgnoreCase);
    private static readonly ConcurrentDictionary<string, CachedPlan> PlanCache = new(StringComparer.OrdinalIgnoreCase);
    private static readonly object ActiveScopesGate = new();
    private static readonly List<WeakReference<ResolverSubscription>> ActiveScopes = new();
    private static readonly List<Action> UnloadCallbacks = new();

    internal static void RegisterUnloadCallback(Action callback) {
        lock (ActiveScopesGate) if (!UnloadCallbacks.Contains(callback)) UnloadCallbacks.Add(callback);
    }

    public static void ClearCaches() {
        RefCache.Clear();
        PlanCache.Clear();
        List<Action> cbs;
        lock (ActiveScopesGate) cbs = [.. UnloadCallbacks];
        foreach (var cb in cbs) try { cb(); } catch { }
    }

    public static void UnloadAll() {
        List<ResolverSubscription> live;
        lock (ActiveScopesGate) {
            live = new List<ResolverSubscription>(ActiveScopes.Count);
            foreach (var weak in ActiveScopes) {
                if (weak.TryGetTarget(out var scope))
                    live.Add(scope);
            }
            ActiveScopes.Clear();
        }
        ClearCaches();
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

    internal string SnapshotThreeContexts() {
#if NET5_0_OR_GREATER
        var sb = new StringBuilder(256);
        foreach (var ctx in this.ThreeContexts()) {
            var ids = ctx.Assemblies.Where(a => !a.IsDynamic).Select(a => $"{a.GetName().Name}:{a.ManifestModule.ModuleVersionId:N}").OrderBy(s => s, StringComparer.OrdinalIgnoreCase);
            _ = sb.Append(ctx.Name).Append('|').Append(ctx.IsCollectible ? '1' : '0').Append('|').Append(RuntimeHelpers.GetHashCode(ctx)).Append('|').AppendJoin(',', ids).Append('\n');
        }
        return Sha256(sb.ToString());
#else
        var ids = AppDomain.CurrentDomain.GetAssemblies().Where(a => !a.IsDynamic && !(a.GetName().Name?.StartsWith("PeScript_", StringComparison.Ordinal) ?? false))
            .Select(a => $"{a.GetName().Name}:{a.ManifestModule.ModuleVersionId:N}").OrderBy(s => s, StringComparer.OrdinalIgnoreCase);
        return Sha256($"net48|{string.Join("|", ids)}");
#endif
    }

    internal RuntimeReferenceScope CreateScope(
        IReadOnlyList<string> compileReferencePaths,
        IReadOnlyList<string> runtimeReferencePaths,
        string runtimeAssemblyPath,
        List<ScriptDiagnostic> diagnostics,
        bool useCache = false
    ) {
        var ctxKey = this.SnapshotThreeContexts();
        var planKey = useCache ? string.Join("|", [ctxKey, runtimeAssemblyPath, "C:", .. compileReferencePaths, "R:", .. runtimeReferencePaths]) : null;
        if (planKey is not null && PlanCache.TryGetValue(planKey, out var cached) && IsPlanFresh(cached, ctxKey))
            return new(cached.Refs, this.TrackSubscription(cached.RuntimeMap, cached.Dirs, cached.RuntimeDir), cached.Fingerprint);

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

        var hostLoadedPaths = new HashSet<string>(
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
        var fpParts = new List<string>();
        var watched = new List<(string, DateTime, long)>();
        foreach (var referencePath in referencePaths.Values.Distinct(StringComparer.OrdinalIgnoreCase)) {
            try {
                var canMap = hostLoadedPaths.Contains(referencePath);
                if (useCache) {
                    var (mref, fp, wUtc, len) = GetCachedRef(referencePath, canMap);
                    metadataReferences.Add(mref);
                    fpParts.Add(fp);
                    var simple = Path.GetFileNameWithoutExtension(referencePath);
                    if (!IsFrameworkAssemblyName(simple) && !simple.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase))
                        watched.Add((Path.GetFullPath(referencePath), wUtc, len));
                } else {
                    metadataReferences.Add(canMap
                        ? MetadataReference.CreateFromFile(referencePath)
                        : MetadataReference.CreateFromImage(File.ReadAllBytes(referencePath), filePath: referencePath));
                }
            } catch (Exception ex) {
                diagnostics.Add(ScriptDiagnosticFactory.Warning(
                    "resolve",
                    $"Could not create metadata reference for '{referencePath}': {ex.Message}"
                ));
            }
        }

        PreferFrameworkTypes(metadataReferences);
        var subscription = this.TrackSubscription(runtimeMap, directories, runtimeDirectory);
        fpParts.Sort(StringComparer.OrdinalIgnoreCase);
        var fingerprint = Sha256($"{ctxKey}|{string.Join("|", fpParts)}");
        if (planKey is not null && !diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error))
            PlanCache[planKey] = new(ctxKey, runtimeMap, directories, runtimeDirectory, metadataReferences, watched, fingerprint);
        return new RuntimeReferenceScope(metadataReferences, subscription, fingerprint);
    }

    private ResolverSubscription TrackSubscription(IReadOnlyDictionary<string, string> runtimeMap, IReadOnlyList<string> dirs, string? runtimeDir) {
        var sub = new ResolverSubscription(this, runtimeMap, dirs, runtimeDir);
        lock (ActiveScopesGate) {
            ActiveScopes.RemoveAll(weak => !weak.TryGetTarget(out _));
            ActiveScopes.Add(new WeakReference<ResolverSubscription>(sub));
        }
        return sub;
    }

    private static bool IsPlanFresh(CachedPlan plan, string ctxKey) =>
        string.Equals(plan.ContextKey, ctxKey, StringComparison.Ordinal)
        && plan.Watched.All(w => { try { var i = new FileInfo(w.Path); return i.Exists && i.LastWriteTimeUtc == w.WriteUtc && i.Length == w.Length; } catch { return false; } });

    private static (MetadataReference Ref, string Fp, DateTime WriteUtc, long Length) GetCachedRef(string path, bool canMap) {
        var full = Path.GetFullPath(path);
        var info = new FileInfo(full);
        if (RefCache.TryGetValue(full, out var ex) && ex.LastWriteUtc == info.LastWriteTimeUtc && ex.Length == info.Length && ex.MemoryMapped == canMap)
            return (ex.Ref, $"{full}:{ex.Mvid?.ToString("N") ?? info.LastWriteTimeUtc.Ticks.ToString()}", info.LastWriteTimeUtc, info.Length);
        var mvid = TryReadDiskMvid(full);
        var mref = canMap ? MetadataReference.CreateFromFile(full) : MetadataReference.CreateFromImage(File.ReadAllBytes(full), filePath: full);
        RefCache[full] = new(info.LastWriteTimeUtc, info.Length, canMap, mvid, mref);
        return (mref, $"{full}:{mvid?.ToString("N") ?? info.LastWriteTimeUtc.Ticks.ToString()}", info.LastWriteTimeUtc, info.Length);
    }

    private static Guid? TryReadDiskMvidCached(string path, bool useCache) {
        if (useCache) try {
            var full = Path.GetFullPath(path);
            var info = new FileInfo(full);
            if (RefCache.TryGetValue(full, out var ex) && ex.LastWriteUtc == info.LastWriteTimeUtc && ex.Length == info.Length) return ex.Mvid;
        } catch { }
        return TryReadDiskMvid(path);
    }

#if NET5_0_OR_GREATER
    private IEnumerable<AssemblyLoadContext> ThreeContexts() {
        yield return this._hostLoadContext;
        foreach (var ctx in AssemblyLoadContext.All.Where(c => !c.IsCollectible && !ReferenceEquals(c, AssemblyLoadContext.Default) && !ReferenceEquals(c, this._hostLoadContext) && IsPeIsolated(c)).OrderBy(c => c.Name ?? "", StringComparer.Ordinal))
            yield return ctx;
        if (!ReferenceEquals(this._hostLoadContext, AssemblyLoadContext.Default))
            yield return AssemblyLoadContext.Default;
    }

    private static bool IsPeIsolated(AssemblyLoadContext ctx) =>
        !ctx.IsCollectible && (
            (ctx.Name is { } n && (n.Contains("PeTools", StringComparison.OrdinalIgnoreCase) || n.Contains("Pe.Tools", StringComparison.OrdinalIgnoreCase) || n.Contains("PeSdk", StringComparison.OrdinalIgnoreCase) || n.Contains("pe-payload", StringComparison.OrdinalIgnoreCase)))
            || ctx.Assemblies.Any(a => !a.IsDynamic && a.GetName().Name is { } s && (s.Equals("Pe.App", StringComparison.OrdinalIgnoreCase) || s.StartsWith("Pe.App.", StringComparison.OrdinalIgnoreCase) || s.StartsWith("Pe.Shared.", StringComparison.OrdinalIgnoreCase) || s.StartsWith("PeSdk", StringComparison.OrdinalIgnoreCase))));
#endif

    private List<Assembly> EnumerateThreeContextAssemblies() =>
#if NET5_0_OR_GREATER
        this.ThreeContexts().SelectMany(c => c.Assemblies).ToList();
#else
        [.. AppDomain.CurrentDomain.GetAssemblies()];
#endif

    private bool IsInNonCollectibleHostContext(Assembly assembly) {
#if NET5_0_OR_GREATER
        var ctx = AssemblyLoadContext.GetLoadContext(assembly);
        return ctx is { IsCollectible: false } && (ReferenceEquals(ctx, AssemblyLoadContext.Default) || ReferenceEquals(ctx, this._hostLoadContext) || IsPeIsolated(ctx));
#else
        return true;
#endif
    }

    private static string Sha256(string value) {
        using var sha = SHA256.Create();
        return string.Concat(sha.ComputeHash(Encoding.UTF8.GetBytes(value)).Select(b => b.ToString("x2")));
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
        foreach (var ctx in this.ThreeContexts())
            if (this.FindMatchingLoaded(ctx.Assemblies, simpleName, preferredPath, requireExistingLocation) is { } hit) return hit;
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
        var ctx = AssemblyLoadContext.GetLoadContext(assembly);
        return ctx is not null && (ReferenceEquals(ctx, this._hostLoadContext) || ReferenceEquals(ctx, AssemblyLoadContext.Default) || IsPeIsolated(ctx));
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
