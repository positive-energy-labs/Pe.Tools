using Autodesk.Revit.UI;
using Pe.App.Generation.Commands;
using Pe.App.Generation.Host;
using Pe.App.Shell;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.FamilyFoundry;
using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Global.Services.ParameterLinks;
using Pe.Revit.Global.Ui;
using Pe.Revit.Operations;
using PeSdk.Public.Db;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using Pe.Revit.Scripting.Execution;
using Pe.Revit.Scripting.Run;
using Pe.Revit.Scripting.Transport;
using Pe.Revit.SettingsRuntime.Modules;
using Pe.Revit.Space;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.Product;
using Serilog;
using System.IO;
using System.Reflection;
#if NET8_0_OR_GREATER
using System.Runtime.Loader;
#endif

namespace Pe.App.Generation;

public sealed class PeAppGeneration : IPeShellGeneration {
    private PeProductHost? _host;
    private IUiDocumentTracker? _documents;
    private IDisposable? _spaceWiring;
    private IDisposable? _cacheWiring;
    private Action<DocumentChange>? _onChanged;
    private Action<ViewActivatedInfo>? _onViewActivated;
    private Action<DocsCloseResult>? _onClosed;
    private IReadOnlyDictionary<string, Op> _ops = new Dictionary<string, Op>(StringComparer.Ordinal);
    private long _ownerToken;
    private int _disposed;

    public string Revision => "1";

    public void Initialize(PeProductHost host) {
        if (host is null) throw new ArgumentNullException(nameof(host));
        this._host = host;

        var documents = host.DocumentTracker
            ?? throw new InvalidOperationException("PeProductHost.DocumentTracker is unavailable.");
        var queue = host.TaskQueue
            ?? throw new InvalidOperationException("PeProductHost.TaskQueue is unavailable.");
        this._documents = documents;

        DocumentTrackerHost.Current = documents;
        DocumentTrackerAccessor.Current = documents;
        DocumentTrackerAccessor.TemporaryDocuments = host.TemporaryDocuments;

        this._onChanged = change => {
            var sandbox = DocumentSandbox.IsInsideRollbackSandbox
                || DocumentSandbox.IsSandboxTransaction(change.TransactionNames);
            DocumentCacheMaintenance.Observe(change, sandbox);
            SyncDigestStore.Observe(change, sandbox);
        };
        documents.Changed += this._onChanged;

        this._cacheWiring = DocumentCacheMaintenance.Wire(documents);
        SyncDigestStore.SettleAbandoned();
        this._spaceWiring = SpaceWorld.Wire(documents);

        this._onViewActivated = info => {
            _ = PeAppShell.ClearToolbarFocusSlot.TryInvoke(clear => clear());
            if (info.Document is { } summary && info.ViewId is { } viewId) {
                MruViewBuffer.Instance.RecordViewActivation(summary, viewId);
            }
            RevitTabColorizer.EnsureStarted();
        };
        documents.ViewActivated += this._onViewActivated;

        this._onClosed = closed => MruViewBuffer.Instance.RemoveDocumentViews(closed.DocumentKeyId);
        documents.Closed += this._onClosed;

        HostRuntime.Initialize(
            queue,
            registry => {
                registry.RegisterModules(RevitSettingsRuntimeRegistration.StructuralModules);
                registry.RegisterRootBindings(RevitSettingsRuntimeRegistration.RootBindings);
                registry.RegisterModules(FamilyModelSettingsRegistration.StructuralModules);
                registry.RegisterRootBindings(FamilyModelSettingsRegistration.RootBindings);
            },
            sessionId: PeAppShell.ConnectedSessionId);

        var modules = HostRuntime.RequireModuleRegistry();
        if (RevitUiSession.TryGetCurrentUIApplication() is { } uiApp)
            OperationMonitor.Attach(uiApp.Application);

        var scripting = new ScriptingBridgeMessageHandler(
            () => RevitUiSession.CurrentUIApplication,
            message => Log.Information("Revit scripting notification: {Message}", message));
        var handlers = new object[] {
            new RequestService(queue, modules, new ThrottleGate()),
            new RevitDataRequestService(),
            scripting
        };

        var generationAssemblies = CollectOperationAssemblies();
        IReadOnlyDictionary<string, Op> discovered;
        try {
            discovered = OpRegistry.Read(generationAssemblies, handlers);
        } catch (ReflectionTypeLoadException rtle) {
            var details = string.Join("; ", rtle.LoaderExceptions
                .Where(static e => e is not null)
                .Select(static e => $"{e!.GetType().Name}: {e.Message}")
                .Distinct());
            throw new InvalidOperationException($"OpRegistry.Read failed: {details}", rtle);
        }
        this._ops = discovered;

        var boundKeys = new List<string>(discovered.Count);
        foreach (var op in discovered.Values.OrderBy(item => item.Key, StringComparer.Ordinal)) {
            if (op.Key == "op.cancel") continue;
            ProductOpDispatcher.BindOperation(host.Catalog, op, queue, documents);
            boundKeys.Add(op.Key);
        }
        var memberRegistry = new CsMemberRegistry();
        _ = PeRunDispatcher.Bind(
            host.Catalog,
            scripting.ExecutionService,
            memberRegistry,
            queue,
            documents,
            RevitReceiptTransport.EnterRequest
        );
        this._ownerToken = PeAppShell.ClaimGenerationOwnership();
        OpRegistry.BoundKeys = boundKeys.ToArray();
        Log.Information("SDK op catalog bound {Count} product operations.", boundKeys.Count);
        PeAppShell.LossServerSlot.Bind(PeLossServer.CalculateStatic);
        PeAppShell.CurrentRequestIdSlot.Bind(() => RevitReceiptTransport.CurrentRequestId);
#if REVIT2025_OR_GREATER
        PeAppShell.SeedShortcutSlot.Bind(revitYear => {
            var state = ProductRuntimeLayout.Current.State.ResolveModuleStatePath("OneFind");
            var marker = Path.Combine(state, $"shortcut-seeded-{revitYear}");
            ShortcutsService.Instance.SeedDefaultShortcut("Pe.App.Commands.PeTools.CmdOneFind", "QQ", marker);
        });
#endif
        PeAppShell.FindLookupSlot.Bind(key =>
            this._ops.TryGetValue(key, out var op)
                ? new FindLookupResult(true, op.Definition.Effect != OpEffect.Read)
                : new FindLookupResult(false, false));
        PeAppShell.FindInvokeSlot.Bind(async (key, requestId, bodyJson, expectedOpenId, isCurrent, onAdmit, ct) => {
            if (!this._ops.TryGetValue(key, out var op))
                return new FindInvokeReply(false, "refused", "OperationUnavailable", "This request cannot run in One Find.", null);
            var (forward, verdict, code, detail, resultJson) = await ProductOpDispatcher.RunFindAsync(
                queue, documents, op, requestId, bodyJson, expectedOpenId, isCurrent, onAdmit, ct).ConfigureAwait(false);
            return new FindInvokeReply(forward, verdict, code, detail, resultJson);
        });
        PeAppShell.FindUiPortSlot.Bind(FindUiPortService.CreateHandler(queue, documents));

        PeAppShell.ApsAuthCommand.Bind(GenerationCommands.ExecuteApsAuth);
        PeAppShell.CacheParametersServiceCommand.Bind(GenerationCommands.ExecuteCacheParametersService);
        PeAppShell.CloseModelCommand.Bind(GenerationCommands.ExecuteCloseModel);
        PeAppShell.PeToolsCommand.Bind(GenerationCommands.ExecutePeTools);

        if (PeAppShell.ParameterLinksUpdater is { } updaterForwarder)
            ParameterLinksService.Instance.Initialize(updaterForwarder, documents);
        else if (PeAppShell.ActiveAddInId is { } addInId)
            ParameterLinksService.Instance.Initialize(addInId, documents);

        _ = PeAppShell.BumpConnectionGeneration();
    }

    public void Dispose() {
        if (Interlocked.Exchange(ref this._disposed, 1) != 0) return;

        var wasOwner = PeAppShell.ClearGenerationSlotsIfOwner(this._ownerToken);
        if (wasOwner)
            OpRegistry.BoundKeys = null;

        if (this._documents is { } documents) {
            if (this._onChanged is not null) documents.Changed -= this._onChanged;
            if (this._onViewActivated is not null) documents.ViewActivated -= this._onViewActivated;
            if (this._onClosed is not null) documents.Closed -= this._onClosed;
        }
        this._onChanged = null;
        this._onViewActivated = null;
        this._onClosed = null;
        this._documents = null;

        this._spaceWiring?.Dispose();
        this._spaceWiring = null;
        this._cacheWiring?.Dispose();
        this._cacheWiring = null;

        ParameterLinksService.Instance.Shutdown(clearShellUpdater: wasOwner);
        RevitTabColorizer.Stop();
        OperationMonitor.Detach();
        HostRuntime.Shutdown();
        ScriptAssemblyLoadService.UnloadAll();

        DocumentTrackerAccessor.TemporaryDocuments = null;
        DocumentTrackerAccessor.Current = null;
        DocumentTrackerHost.Current = null;
        this._ops = new Dictionary<string, Op>(StringComparer.Ordinal);
        this._host = null;
    }

    private static IEnumerable<Assembly> CollectOperationAssemblies() {
        var seed = new HashSet<Assembly> {
            typeof(PeAppGeneration).Assembly,
            typeof(ProductOpDispatcher).Assembly,
            typeof(OpRegistry).Assembly,
            typeof(Pe.Revit.DocumentData.Parameters.ParameterValueApplier).Assembly,
            typeof(Pe.Revit.FamilyFoundry.FamilyModelSettingsRegistration).Assembly,
            typeof(Pe.Revit.Placement.DuctPlacer).Assembly,
            typeof(Pe.Revit.Space.SpaceWorld).Assembly,
            typeof(Pe.Revit.Takeoff.TakeoffAtlas).Assembly,
            typeof(Pe.Revit.Scripting.Transport.ScriptingBridgeMessageHandler).Assembly,
            typeof(Pe.Revit.Operations.OperationMonitor).Assembly
        };
#if NET8_0_OR_GREATER
        var alc = AssemblyLoadContext.GetLoadContext(typeof(PeAppGeneration).Assembly);
        if (alc is not null) {
            foreach (var asm in alc.Assemblies)
                if (OpRegistry.CanDeclareOperations(asm)) _ = seed.Add(asm);
        }
#else
        foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
            if (OpRegistry.CanDeclareOperations(asm)) _ = seed.Add(asm);
#endif
        return seed.Where(OpRegistry.CanDeclareOperations);
    }
}
