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
using Pe.Shared.HostContracts.Run;
using Pe.Shared.Product;
using Serilog;
using System.IO;
using Pe.App.Host;

namespace Pe.App.Generation;

public sealed class PeAppGeneration : IPeShellGeneration {
    private IUiDocumentTracker? _documents;
    private IDisposable? _spaceWiring;
    private IDisposable? _cacheWiring;
    private Action<DocumentChange>? _onChanged;
    private Action<ViewActivatedInfo>? _onViewActivated;
    private Action<DocsCloseResult>? _onClosed;
    private long _ownerToken;
    private int _disposed;

    public string Revision => "1";

    public void Initialize(PeProductHost host) {
        if (host is null) throw new ArgumentNullException(nameof(host));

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

        var modules = new Pe.Shared.StorageRuntime.Modules.SettingsRuntimeRegistry();
        modules.RegisterModules(RevitSettingsRuntimeRegistration.StructuralModules);
        modules.RegisterRootBindings(RevitSettingsRuntimeRegistration.RootBindings);
        modules.RegisterModules(FamilyModelSettingsRegistration.StructuralModules);
        modules.RegisterRootBindings(FamilyModelSettingsRegistration.RootBindings);
        HostRuntime.Initialize(modules.GetModules().Count(), PeAppShell.ConnectedSessionId);
        if (RevitUiSession.TryGetCurrentUIApplication() is { } uiApp)
            OperationMonitor.Attach(uiApp.Application);

        var scripting = new ScriptingBridgeMessageHandler(
            () => RevitUiSession.CurrentUIApplication,
            message => Log.Information("Revit scripting notification: {Message}", message));
        var members = new CsMemberRegistry();
        var settings = new RequestService(modules);
        members.Add(CopyInspectionOp.Inspect, requiresVia: true, revitThread: true);
        members.Add(DocumentChangeOps.Check);
        members.Add(FamilyFoundryBridgeOps.ApplyLoaded, requiresVia: true);
        members.Add(FamilyFoundryBridgeOps.CaptureLoaded);
        members.Add(FamilyFoundryBridgeOps.PlanLoaded);
        members.Add(FamilyFoundryBridgeOps.ApplyFamily, requiresVia: true);
        members.Add(FamilyFoundryBridgeOps.BuildFamily, revitThread: true);
        members.Add(FamilyFoundryBridgeOps.CaptureFamily);
        members.Add(FamilyVerifyBridgeOps.LoadTest);
        members.Add(FamilyVerifyBridgeOps.Look);
        members.Add(ParameterBridgeOps.Apply, requiresVia: true);
        members.Add(ParameterBridgeOps.Plan, requiresVia: true);
        members.Add(PlacementBuildOps.Build, requiresVia: true);
        members.Add(ProjectHomeOps.Answer, writes: ["projectHome"]);
        members.Add(ProjectHomeOps.Get);
        members.Add(ProjectHomeOps.Set, writes: ["projectHome"]);
        members.Add(RehearsalBridgeOps.Run, requiresVia: true);
        members.Add(RevitDataRequestService.ReleaseTemporaryDocument, revitThread: true, requiresFence: true);
        members.Add(RevitDataRequestService.TemporaryDocumentStatus, revitThread: true);
        members.Add(RevitDataRequestService.ApplyDuctsCore, requiresVia: true, writes: ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"]);
        members.Add(RevitDataRequestService.PreviewDuctsCore);
        members.Add(RevitDataRequestService.AssignDuctFanCore, requiresVia: true);
        members.Add(RevitDataRequestService.PreviewAssignDuctFanCore);
        members.Add(RevitDataRequestService.HealDuctsCore, requiresVia: true);
        members.Add(RevitDataRequestService.PreviewHealDuctsCore);
        members.Add(RevitDataRequestService.PutBackDuctsCore, requiresVia: true, writes: ["ductLosses"]);
        members.Add(RevitDataRequestService.GetDuctRoster);
        members.Add(RevitDataRequestService.GetDuctWalk);
        members.Add(RevitDataRequestService.GetDuctTablesCore);
        members.Add(RevitDataRequestService.AcquireTemporaryFamily);
        members.Add(RevitDataRequestService.GetMepSegmentSizes);
        members.Add(RevitDataRequestService.GetMepSystemMembers);
        members.Add(RevitDataRequestService.PostRibbonCommand, requiresVia: true);
        members.Add(RevitDataRequestService.PlaceFamilyCore);
        members.Add(RevitDataRequestService.RefreshParametersServiceCacheCore, revitThread: true);
        members.Add(RevitDataRequestService.LensCore);
        members.Add(RevitDataRequestService.NavigateCore);
        members.Add(RevitDataRequestService.GetRecentViews);
        members.Add(RevitDataRequestService.ShowElementsCore);
        members.Add(RevitDataRequestService.ListRibbonCommands, requiresVia: true);
        members.Add(RevitDataRequestService.ResolveFamilyInstancesCore);
        members.Add(RevitDataRequestService.DrawRoomCore, requiresVia: true, writes: ["regionRecord"]);
        members.Add(RevitDataRequestService.GetRoomsEnvelopeCore);
        members.Add(RevitDataRequestService.MergeRoomsCore, requiresVia: true, writes: ["regionRecord"]);
        members.Add(RevitDataRequestService.PartitionRoomsCore, requiresVia: true, writes: ["regionRecord", "runTraces"]);
        members.Add(RevitDataRequestService.GetRoomsRoster);
        members.Add(RevitDataRequestService.GetRoomsSnapshotCore);
        members.Add(RevitDataRequestService.GetRoomsTraceCore);
        members.Add(RevitDataRequestService.WriteRoomsCore, requiresVia: true, writes: ["regionRecord"]);
        members.Add(RevitDataRequestService.AdoptTakeoffRegionsCore, requiresVia: true, writes: ["regionRecord", "takeoffRegistry", "partitionEnclosure"]);
        members.Add(RevitDataRequestService.GetTakeoffCandidatesCore);
        members.Add(RevitDataRequestService.PartitionTakeoffCore, requiresVia: true, writes: ["regionRecord", "runTraces"]);
        members.Add(RevitDataRequestService.GetTakeoffRecordReplacements, requiresVia: true);
        members.Add(RevitDataRequestService.LinkTakeoffRhvacCore, requiresVia: true, writes: ["regionRecord"]);
        members.Add(RevitDataRequestService.PreflightTakeoffRhvacCore, requiresVia: true);
        members.Add(RevitDataRequestService.GetTakeoffSnapshotCore);
        members.Add(RevitJournalOps.JournalTail, revitThread: true);
        members.Add(ScheduleBridgeOps.Apply, requiresVia: true);
        members.Add(ScheduleBridgeOps.Capture);
        members.Add(ScheduleBridgeOps.ApplyCells, requiresVia: true);
        members.Add(SpaceOps.Status);
        members.Add(SpaceSceneOps.Export);
        members.Add(RevitDataRequestService.ApplyScheduleCore, requiresVia: true);
        members.Add(RevitDataRequestService.OpenFamilyCore);
        members.Add(RevitDataRequestService.ApplyParameterLinksCore, requiresVia: true, writes: ["parameterLinks"]);
        members.Add(RevitDataRequestService.PreviewParameterLinksCore);
        members.Add(RevitDataRequestService.GetElectricalRoster);
        members.Add(RevitDataRequestService.GetLoadedFamiliesCatalogCore);
        members.Add(RevitDataRequestService.GetProjectBrowserCore);
        members.Add(RevitDataRequestService.GetProjectIndexCore);
        members.Add(RevitDataRequestService.GetScheduleCatalogCore);
        members.Add(RevitDataRequestService.GetRevitAgentContextSummaryCore);
        members.Add(RevitDataRequestService.GetRevitViewImageCore);
        members.Add(RevitDataRequestService.GetFocusedViewImageCore);
        members.Add(RevitDataRequestService.GetRevitAgentViewRenderingStateCore);
        members.Add(RevitDataRequestService.GetDataTablesCore);
        members.Add(RevitDataRequestService.GetElementContextQueryCore);
        members.Add(RevitDataRequestService.GetParameterLinksCore);
        members.Add(RevitDataRequestService.GetScheduleQueryCore);
        members.Add(RevitDataRequestService.GetLoadedFamiliesMatrixCore);
        members.Add(RevitDataRequestService.ResolveRevitAgentContextCore);
        members.Add(RevitDataRequestService.ResolveUnitValueCore);
        members.Add(scripting.ComposePodMember);
        members.Add(scripting.Execute);
        members.Add(scripting.BootstrapWorkspace, revitThread: true);
        members.Add(settings.GetFieldOptions);
        members.Add(settings.GetSchema);
        members.Add(settings.ValidateSettings);
        members.Add(members.Describe);
        _ = PeRunDispatcher.Bind(host.Catalog, scripting.ExecutionService, members, queue, documents, RevitReceiptTransport.EnterRequest);
        this._ownerToken = PeAppShell.ClaimGenerationOwnership();
        PeAppShell.LossServerSlot.Bind(PeLossServer.CalculateStatic);
        PeAppShell.CurrentRequestIdSlot.Bind(() => RevitReceiptTransport.CurrentRequestId);
#if REVIT2025_OR_GREATER
        PeAppShell.SeedShortcutSlot.Bind(revitYear => {
            var state = ProductRuntimeLayout.Current.State.ResolveModuleStatePath("OneFind");
            var marker = Path.Combine(state, $"shortcut-seeded-{revitYear}");
            ShortcutsService.Instance.SeedDefaultShortcut("Pe.App.Commands.PeTools.CmdOneFind", "QQ", marker);
        });
#endif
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
    }
}
