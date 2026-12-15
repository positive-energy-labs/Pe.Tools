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

/// <summary>
///     Builds the per-run reference scope: what a script compiles against and what its binds
///     load at runtime. The hot-reload policy lives here and is decided by STALENESS, not by
///     what the host happens to have loaded:
///     <list type="bullet">
///         <item>Pinned assemblies (script/host contracts, Revit API) always use the host's
///         loaded copy — their types cross the script&lt;-&gt;host boundary and two loaded copies
///         of an assembly are two incompatible sets of .NET types.</item>
///         <item>Everything else uses the host copy only when it is the same build (MVID) as
///         the disk candidate; a rebuilt dll is byte-loaded fresh each run, so the file is
///         never locked and "rebuild -&gt; rerun script" just works.</item>
///         <item>A file of the host's own bundle that the host has not loaded yet binds through
///         that bundle's owning context when the script first asks (SCT-77), never as a
///         collectible copy the host's libraries could later be handed.</item>
///         <item>The compiled script itself loads into a per-run AssemblyLoadContext so these
///         rules are consulted before the default context can silently answer with a stale
///         host copy (see ResolverSubscription.ScriptLoadContext).</item>
///     </list>
///     Compile-side references follow the same rule so compile-time and runtime always agree.
/// </summary>
public sealed class ScriptAssemblyLoadService {
    internal RuntimeReferenceScope CreateScope(
        IReadOnlyList<string> compileReferencePaths,
        IReadOnlyList<string> runtimeReferencePaths,
        string runtimeAssemblyPath,
        List<ScriptDiagnostic> diagnostics
    ) {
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
                runtimeResolutionState.AssemblyMap,
                runtimeResolutionState.ProbeDirectories,
                runtimeAssemblyPath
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

            AddAssemblyPath(assemblyMap, assemblyPath, diagnostics, alreadyLoadedAssemblyNames);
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

        AddAssemblyPath(referencePaths, runtimeAssemblyPath, diagnostics, alreadyLoadedAssemblyNames);

        foreach (var assemblyPath in compileReferencePaths)
            AddAssemblyPath(referencePaths, assemblyPath, diagnostics, alreadyLoadedAssemblyNames);

        foreach (var assemblyPath in runtimeReferencePaths)
            AddAssemblyPath(referencePaths, assemblyPath, diagnostics, alreadyLoadedAssemblyNames);

        // CreateFromFile memory-maps and holds the file handle until GC; byte-images keep freshly
        // built dev dlls rebuildable. Host-loaded files are locked by the host anyway.
        var hostLoadedPaths = new HashSet<string>(
            AppDomain.CurrentDomain.GetAssemblies()
                .Where(assembly => !assembly.IsDynamic && !string.IsNullOrWhiteSpace(assembly.Location))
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

    private static void AddAssemblyPath(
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

        var loadedCandidates = AppDomain.CurrentDomain.GetAssemblies()
            .Where(assembly =>
                !assembly.IsDynamic
                && assembly.GetName().Name != null
                && assembly.GetName().Name.Equals(simpleName, StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(assembly.Location)
                && File.Exists(assembly.Location)
            )
            .ToList();
        // Single-era loader: this is 0 or 1 assembly. When two same-name copies are loaded
        // side-by-side, prefer the one the intended candidate path points at (else first) so the
        // staleness check compares against the build the caller meant, not an arbitrary namesake.
        var alreadyLoaded = loadedCandidates.FirstOrDefault(a => PathsMatch(a.Location, assemblyPath))
                            ?? loadedCandidates.FirstOrDefault();
        // Compile-time and run-time must agree: whatever path lands in this map is BOTH what the
        // script compiles against and what the resolver loads. Compiling against one build and
        // running another ends in MissingMethodException.
        if (alreadyLoaded != null && ShouldUseLoadedCopy(alreadyLoaded, assemblyPath)) {
            assemblyMap[simpleName] = alreadyLoaded.Location;
            if (alreadyLoadedAssemblyNames.Add(simpleName)) {
                // A pinned assembly whose disk candidate is a newer build cannot hot-reload (its
                // types cross the script<->host boundary) — but it must never be SILENT about it.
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

    private static void TryAddProbeDirectory(
        ISet<string> probeDirectories,
        string assemblyPath
    ) {
        var directory = Path.GetDirectoryName(assemblyPath);
        if (!string.IsNullOrWhiteSpace(directory) && Directory.Exists(directory))
            _ = probeDirectories.Add(directory);
    }

    // Types from these assemblies cross the script<->host boundary: the host hands the script a
    // PeScriptContainer context, Revit API objects, and shared contract types. In .NET, two loaded
    // copies of the same assembly are two DISTINCT sets of types ("type X is not castable to type
    // X"), so for these the script must use the exact copies the host already has — a newer build
    // on disk is deliberately ignored. Everything else may be swapped per run.
    private static readonly string[] HostPinnedAssemblyNames = [
        "Pe.Revit.Scripting",
        "Pe.Shared.Scripting",
        "Pe.Shared.HostContracts"
    ];

    private static bool IsHostPinnedAssemblyName(string assemblyName) =>
        HostPinnedAssemblyNames.Contains(assemblyName, StringComparer.OrdinalIgnoreCase)
        || assemblyName.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase);

    // Decides the core hot-reload question: may this bind reuse the copy the host already loaded,
    // or must the script get a fresh copy read from disk? "Loaded copy" is only correct when it is
    // pinned (type identity required) or literally the same build as the disk candidate.
    private static bool ShouldUseLoadedCopy(Assembly loadedAssembly, string? diskCandidatePath) {
        var simpleName = loadedAssembly.GetName().Name ?? string.Empty;
        if (IsHostPinnedAssemblyName(simpleName) || IsFrameworkAssemblyName(simpleName))
            return true;

        // No alternative on disk to offer — the loaded copy is all there is.
        if (string.IsNullOrWhiteSpace(diskCandidatePath) || !File.Exists(diskCandidatePath))
            return true;

        // NO same-path fast path: "a loaded dll's file cannot have changed" is false — a build can
        // replace the file at the loaded path (rename-and-write) while the old image stays mapped,
        // so same path is NOT proof of same bytes. That assumption silently executed a stale
        // ProjectReference dll in the field (2026-08-10); the MVID read below is the only truth.
        // MVID = a GUID the compiler stamps into every build; equal MVIDs means literally the
        // same build. Different MVID means the disk file is a different (typically rebuilt)
        // binary -> hot-reload it. Unreadable disk file -> keep the safe loaded copy.
        var diskMvid = TryReadDiskMvid(diskCandidatePath);
        return diskMvid == null || diskMvid.Value == loadedAssembly.ManifestModule.ModuleVersionId;
    }

    /// <summary>True when the loaded copy is being kept even though the disk candidate is a
    /// different build — only possible for host-pinned assemblies (everything else hot-reloads).
    /// Surfaced loudly: silently executing code that differs from disk corrupts verification
    /// verdicts.</summary>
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
        private readonly IReadOnlyDictionary<string, string> _assemblyMap;
#if NET5_0_OR_GREATER
        // The script and its hot-reloaded dependencies live in this per-run context. Its Load()
        // override is consulted BEFORE the default context, which is the only way a fresh disk
        // build can beat a copy the host already loaded (the default context resolves already-
        // loaded names silently, without ever raising a Resolving event).
        private readonly ScriptLoadContext _scriptLoadContext;
        // SCT-77 ownership anchor: the host bundle is the folder of the loaded, host-pinned
        // scripting runtime (runtimeAssemblyPath: production passes the loaded
        // Pe.Revit.Scripting, which ships flat beside Pe.Space in payload\Pe.App\), and its owner
        // is that assembly's own context. A merely loaded neighbour proves nothing: an external
        // rebuild's folder can hold unrelated loaded dlls, and promoting it would end hot reload.
        private readonly (AssemblyLoadContext Owner, string Directory)? _bundle;
#endif
        private readonly IReadOnlyList<string> _probeDirectories;
        private readonly Dictionary<string, Assembly> _scopeLoadedAssemblies = new(StringComparer.OrdinalIgnoreCase);
        private bool _disposed;

        public ResolverSubscription(
            IReadOnlyDictionary<string, string> assemblyMap,
            IReadOnlyList<string> probeDirectories,
            string runtimeAssemblyPath
        ) {
            this._assemblyMap = assemblyMap;
            this._probeDirectories = probeDirectories;
#if NET5_0_OR_GREATER
            this._scriptLoadContext = new ScriptLoadContext(this);
            this._bundle = FindBundle(runtimeAssemblyPath);
#else
            this._appDomainHandler = this.OnAssemblyResolve;
            AppDomain.CurrentDomain.AssemblyResolve += this._appDomainHandler;
#endif
        }

        public Assembly LoadScriptAssembly(byte[] assemblyBytes) {
#if NET5_0_OR_GREATER
            return this._scriptLoadContext.LoadFromStream(new MemoryStream(assemblyBytes));
#else
            // .NET Framework has no load contexts; byte-loaded assemblies bind their deps via
            // AssemblyResolve (subscribed above), which applies the same staleness rules.
            return Assembly.Load(assemblyBytes);
#endif
        }

#if NET5_0_OR_GREATER
        private sealed class ScriptLoadContext(ResolverSubscription owner)
            : AssemblyLoadContext($"PeScript-{Guid.NewGuid():N}", isCollectible: true) {
            // Returning null falls through to the default context (host copies, framework);
            // returning an assembly short-circuits it. Resolve() makes that call per name.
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

            // A copy the host loaded from a real file wins only when it is pinned (type identity
            // crosses the script<->host boundary) or identical to the disk candidate. A stale
            // host copy loses to the rebuilt dll — that is the hot-reload path. Byte-loaded
            // copies from earlier script runs have an empty Location and never count as host
            // copies, so a previous run's version can't satisfy this run's binds.
            var loadedCandidates = AppDomain.CurrentDomain.GetAssemblies()
                .Where(assembly =>
                    !assembly.IsDynamic
                    && !string.IsNullOrWhiteSpace(assembly.Location)
                    && assembly.GetName().Name != null
                    && assembly.GetName().Name.Equals(simpleName, StringComparison.OrdinalIgnoreCase)
                )
                .ToList();
            // Prefer the loaded copy at the resolved candidate path (else first); a no-op under the
            // single-era loader, correct when same-name copies coexist.
            var alreadyLoaded = loadedCandidates.FirstOrDefault(a => PathsMatch(a.Location, assemblyPath))
                                ?? loadedCandidates.FirstOrDefault();
            if (alreadyLoaded != null && ShouldUseLoadedCopy(alreadyLoaded, assemblyPath))
                return alreadyLoaded;

            if (string.IsNullOrWhiteSpace(assemblyPath) || !File.Exists(assemblyPath))
                return null;

#if NET5_0_OR_GREATER
            // SCT-77: a file of the host's bundle has ONE owning context. A collectible copy here
            // either splits type identity or is refused ("A non-collectible assembly may not
            // reference a collectible assembly") once the host's own libraries bind the same name.
            // net48 has no load contexts and keeps its byte-load below unchanged. Only a FIRST bind
            // (no copy loaded at all) is decided here; a stale loaded copy keeps the hot-reload path.
            if (alreadyLoaded == null && this._bundle is { } bundle && IsInDirectory(assemblyPath, bundle.Directory)
                && LoadThroughBundleOwner(bundle.Owner, assemblyName, assemblyPath) is { } owned)
                return owned;
#endif

            try {
                // Byte-load so the dll file is never locked and each run rereads the freshly built
                // dll; the collectible per-run context becomes unloadable after execution.
                // Ceiling: dlls with native sidecars lose next-to-file probing — none exist today.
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

#if NET5_0_OR_GREATER
        // The bundle exists only when the runtime assembly is loaded from exactly that path into one
        // non-collectible context; otherwise nothing is owned and every bind keeps the byte-load.
        private static (AssemblyLoadContext, string)? FindBundle(string runtimeAssemblyPath) {
            var owners = AppDomain.CurrentDomain.GetAssemblies()
                .Where(assembly => !assembly.IsDynamic && PathsMatch(assembly.Location, runtimeAssemblyPath))
                .Select(AssemblyLoadContext.GetLoadContext)
                .Where(context => context is { IsCollectible: false })
                .Distinct()
                .ToList();
            return owners.Count == 1
                ? (owners[0]!, Path.GetDirectoryName(Path.GetFullPath(runtimeAssemblyPath))!)
                : null;
        }

        // Full-path folder equality, never a prefix: a sibling "bundle-x" or a subfolder is not the bundle.
        private static bool IsInDirectory(string candidatePath, string directory) =>
            string.Equals(Path.GetDirectoryName(Path.GetFullPath(candidatePath)), directory,
                OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

        // The owner resolves the name through its own Load (not this resolver: no recursion), as
        // the host itself will later. Its answer must BE the candidate the script compiled
        // against; any other copy fails closed. An owner that cannot resolve the name at all
        // returns null to the existing byte-load.
        private static Assembly? LoadThroughBundleOwner(AssemblyLoadContext owner, AssemblyName assemblyName, string candidatePath) {
            Assembly loaded;
            try {
                loaded = owner.LoadFromAssemblyName(assemblyName);
            } catch (FileNotFoundException ex) when (owner == AssemblyLoadContext.Default && NamesOnly(ex, assemblyName)) {
                // Session lane: PayloadHost.LoadDev LoadFrom's the payload into Default, whose by-name
                // load raises AssemblyResolve with no requesting assembly, so the runtime's LoadFrom
                // handler cannot answer. That handler binds the host's own later request as
                // <requester folder>\<name>.dll, which is exactly this in-bundle candidate.
                loaded = Assembly.LoadFrom(candidatePath);
            } catch (FileNotFoundException ex) when (NamesOnly(ex, assemblyName)) {
                return null;
            }
            var candidateMvid = TryReadDiskMvid(candidatePath);
            if (PathsMatch(loaded.Location, candidatePath) && candidateMvid == loaded.ManifestModule.ModuleVersionId)
                return loaded;
            throw new FileLoadException(
                $"Script dependency '{assemblyName.Name}': the host bundle context '{owner.Name}' resolved "
                + $"'{loaded.Location}' (MVID {loaded.ManifestModule.ModuleVersionId}), not the candidate '{candidatePath}' "
                + $"(MVID {candidateMvid}) the script compiled against. Refusing to bind a different copy.",
                assemblyName.FullName);
        }

        // "The owner cannot find it" is a chain of FileNotFoundExceptions that name ONLY the requested
        // assembly (.NET 8 wraps a Resolving/AssemblyResolve handler's fault as the inner exception
        // of an outer one naming the request). Any other name is a handler or transitive failure:
        // it propagates instead of being read as "not found" and falling back.
        private static bool NamesOnly(Exception? exception, AssemblyName requested) {
            for (; exception != null; exception = exception.InnerException) {
                if (exception is not FileNotFoundException { FileName: { } fileName })
                    return false;
                try {
                    if (!string.Equals(new AssemblyName(fileName).Name, requested.Name, StringComparison.OrdinalIgnoreCase))
                        return false;
                } catch (Exception) {
                    return false; // unparsable FileName: no match
                }
            }
            return true;
        }
#endif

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
