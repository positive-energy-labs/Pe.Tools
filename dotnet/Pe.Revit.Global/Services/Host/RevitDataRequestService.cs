using Pe.Shared.Product;
using Pe.Revit.DocumentData.Schedules;
using Pe.Revit.DocumentData.AgentContext;
using Pe.Revit.DocumentData.Electrical;
using Pe.Revit.DocumentData.Families.Loaded.Collectors;
using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.DocumentData.ProjectBrowser;
using Pe.Revit.DocumentData.ProjectIndex;
using Pe.Revit.DocumentData.Schedules.Collect;
using Pe.Revit.DocumentData.Schedules.DataTables;
using Pe.Revit.DocumentData.Selection;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Failures;
using Pe.Revit.Global.Services.Aps;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.ParameterLinks;
using Pe.Revit.Operations;
using Pe.Revit.Parameters;
using Pe.Revit.Rehearsal;
using Pe.Revit.Takeoff;
using PeSdk.Public.Db;
using PeSdk.Public.Identity;
using PeSdk.Public.Ui;
using System.Collections.Concurrent;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Mep;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Families;
using Pe.Shared.RevitData.Schedules;
using Pe.Shared.RevitData.Takeoffs;
using System.Globalization;
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

internal static class RevitDataRequestService {
    internal static MepSystemMembersData GetMepSystemMembers(MepSystemMembersRequest request, ProjectDocument document) =>
        MepRead(Pe.Revit.Global.Lib.Mep.MepSystemReads.Members(document.Value, request));

    internal static MepSegmentSizesData GetMepSegmentSizes(MepSegmentSizesRequest request, ProjectDocument document) =>
        MepRead(Pe.Revit.Global.Lib.Mep.MepSystemReads.SegmentSizes(document.Value, request));

    private static T MepRead<T>(Pe.Revit.Global.Lib.Mep.MepReadResult<T> result) where T : class =>
        result.Refusal is { } refusal
            ? throw BridgeOperationExceptions.BadRequest(refusal.Message,
                [BridgeOperationExceptions.Issue(refusal.Path, refusal.Code, refusal.Message, null)])
            : result.Value!;

    internal static TakeoffSnapshotResponse GetTakeoffSnapshotCore(TakeoffReadRequest request, ProjectDocument activeDocument) =>
        RunTakeoff(activeDocument.Value, document =>
            new TakeoffSnapshotResponse(DocumentReading.Here(document), TakeoffAtlas.Snapshot(document, request)));

    internal static TakeoffCandidatesData GetTakeoffCandidatesCore(TakeoffCandidatesRequest request, ProjectDocument activeDocument) =>
        RunTakeoff(activeDocument.Value, document => new TakeoffCandidatesData(TakeoffAtlas.CandidateRegions(document, request)));

    internal static RoomsEnvelopeResponse GetRoomsEnvelopeCore(RoomsEnvelopeRequest request, ProjectDocument activeDocument) =>
        RunTakeoff(activeDocument.Value, document => new RoomsEnvelopeResponse(DocumentReading.Here(document), RoomsEnvelope.Read(document, request)));

    internal static TakeoffRecordReplacements GetTakeoffRecordReplacements(NoRequest _, ProjectDocument document) =>
        TakeoffRecords.Replacements(document.Value);

    internal static TakeoffAdoptResult AdoptTakeoffRegionsCore(TakeoffAdoptRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        RunTakeoff(activeDocument.Value, (document) => TakeoffAtlas.AdoptZones(document, request), "Pe Adopt Takeoff Regions");

    internal static TakeoffPartitionResult PartitionTakeoffCore(TakeoffPartitionRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        RunTakeoff(activeDocument.Value, (document) => TakeoffAtlas.Partition(document, request), "Pe Partition Takeoff Zone");

    internal static TakeoffRhvacLinksData PreflightTakeoffRhvacCore(TakeoffRhvacLinksRequest request, ProjectDocument activeDocument) =>
        RunTakeoff(activeDocument.Value, document => new TakeoffRhvacLinksData(TakeoffAtlas.LinkRhvacBatch(document, request, commit: false)));

    internal static TakeoffRhvacLinksData LinkTakeoffRhvacCore(TakeoffRhvacLinksRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        RunTakeoff(
            activeDocument.Value,
            (document) => new TakeoffRhvacLinksData(TakeoffAtlas.LinkRhvacBatch(document, request)),
            "Pe Link Takeoff Rooms to RHVAC");

    internal static RoomsSnapshotData GetRoomsRoster(NoRequest _, ProjectDocument document) => Rooms.Roster(document.Value);

    internal static RoomsSnapshotData GetRoomsSnapshotCore(RoomsReadRequest request, ProjectDocument activeDocument) =>
        RunTakeoff(activeDocument.Value, doc => Rooms.Snapshot(doc, request.View));

    internal static DuctSnapshotData GetDuctRoster(DuctSnapshotRequest request, ProjectDocument document) =>
        Lib.Mep.DuctSnapshots.Snapshot(document.Value, request.Slots,
            new DuctSnapshotSelector(Kind: DuctSelectorKind.Roster), metadataOnly: true);

    internal static DuctSnapshotData GetDuctWalk(DuctSnapshotRequest request, ProjectDocument document) {
        if (request.Selector is not { } selector || selector.Kind is DuctSelectorKind.Document or DuctSelectorKind.Roster
            || selector.Kind == DuctSelectorKind.From && selector.UnitId is null
            || selector.Kind == DuctSelectorKind.Ids && selector.Ids is not { Count: > 0 and <= 4096 }
            || selector.Kind == DuctSelectorKind.Systems && selector.SystemIds is not { Count: > 0 and <= 32 })
            throw BridgeOperationExceptions.BadRequest("A walk requires a start unit, explicit element ids or system ids.");
        return Lib.Mep.DuctSnapshots.Snapshot(document.Value, request.Slots, selector);
    }

    internal static DuctApplyResult ApplyDuctsCore(DuctApplyRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        ApplyDucts(request, activeDocument, false);

    internal static DuctApplyResult PreviewDuctsCore(DuctApplyRequest request, ProjectDocument activeDocument) =>
        ApplyDucts(request, activeDocument, true);

    private static DuctApplyResult ApplyDucts(DuctApplyRequest request, ProjectDocument activeDocument, bool preview) {
        var document = activeDocument.Value;
        if (!preview && document.IsReadOnly)
            throw BridgeOperationExceptions.Conflict(
                "The active project document is read-only.",
                [BridgeOperationExceptions.Issue("$", "DuctsDocumentReadOnly", "The active project document is read-only.",
                    "Open a writable project document and retry, or plan with ducts.apply.plan.")]);
        if (request.Store is null)
            throw BridgeOperationExceptions.Conflict(
                "ducts.apply needs the store read from ducts.snapshot.",
                [BridgeOperationExceptions.Issue("$.store", "DuctsStoreMissing", "The request carries no store.",
                    "Send ducts.snapshot's store (or { \"version\": 1 } when it has none) with the changes merged in.")]);
        try {
            return Lib.Mep.DuctApplier.Apply(document, request, preview);
        } catch (BridgeOperationException) {
            throw;
        } catch (Exception ex) {
            Serilog.Log.Error(ex, "ducts.apply failed outside a stage");
            throw BridgeOperationExceptions.Unexpected("DuctsApplyException", ex, "Run ducts.apply.plan and read each refusal, then retry.");
        }
    }

    internal static DuctPutBackResult PutBackDuctsCore(DuctPutBackRequest request, ProjectDocument activeDocument, ModelWrite scope) {
        if (activeDocument.Value.IsReadOnly)
            throw BridgeOperationExceptions.Conflict("The project document is read-only. Open a writable document and retry.");
        try { return Lib.Mep.DuctPutBack.Run(activeDocument.Value, request); }
        catch (ArgumentException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    internal static DuctHealResult HealDuctsCore(DuctHealRequest request, ProjectDocument activeDocument, ModelWrite scope, CancellationToken cancellationToken) =>
        HealDucts(request, activeDocument, false, scope, cancellationToken);

    internal static DuctHealResult PreviewHealDuctsCore(DuctHealRequest request, ProjectDocument activeDocument, TransactRead scope, CancellationToken cancellationToken) =>
        HealDucts(request, activeDocument, true, scope, cancellationToken);

    private static DuctHealResult HealDucts(DuctHealRequest request, ProjectDocument activeDocument, bool preview, OperationScope scope, CancellationToken cancellationToken) {
        var document = activeDocument.Value;
        if (document.IsReadOnly)
            throw BridgeOperationExceptions.Conflict("The active project document is read-only.",
                [BridgeOperationExceptions.Issue("$", "DuctsDocumentReadOnly", "The active project document is read-only.", "Open a writable project document and retry.")]);
        try {
            if (!preview) return Lib.Mep.DuctHealer.Heal(document, request, false, scope, cancellationToken);
            if (Lib.Mep.DuctWritePreflight.Refusal(document, request) is { } guard)
                return Lib.Mep.DuctHealer.RefusedPreviewResult(request, guard);
            var execution = Lib.Mep.DuctHealer.Rehearse(document, request, new RehearsalRunSpec(
                "ducts.heal.preview", Lib.Mep.DuctHealer.ComputeRecipeSha(request),
                Scope: (TransactRead)scope, CancellationToken: cancellationToken));
            return UnwrapRehearsalPreview(document, execution, Lib.Mep.DuctHealer.TargetElementIds(request), cancellationToken);
        } catch (BridgeOperationException) { throw; }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex) {
            Serilog.Log.Error(ex, "ducts.heal failed outside an item");
            throw BridgeOperationExceptions.Unexpected("DuctsHealException", ex, "Run ducts.heal.preview and read each refusal, then retry.");
        }
    }

    internal static T UnwrapRehearsalPreview<T>(Autodesk.Revit.DB.Document document, RehearsalExecution<T> execution, IEnumerable<long> ids, CancellationToken cancellationToken) {
        var outcome = execution.Outcome;
        if (outcome.State == RehearsalState.Cancelled) throw new OperationCanceledException(outcome.Reason, cancellationToken);
        if (outcome.State == RehearsalState.Incident)
            throw BridgeOperationExceptions.Unexpected("RehearsalRestorationIncident",
                new InvalidOperationException(outcome.Reason ?? "Rehearsal restoration could not be confirmed."),
                "Inspect Revit state before saving; uncertain restoration is an incident.");
        if (outcome.State == RehearsalState.Refused) {
            if (Lib.WorksharingDisclosures.Disclose(document, ids) is { } disclosed) {
                var named = string.Join(", ", disclosed.Elements.Select(e => $"{e.Id} {e.Name} ({e.Status})"));
                var message = $"Rehearsal refused on a workshared model. It could borrow {named}. No transaction was opened.";
                throw BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue("$", "DuctsRehearsalWouldBorrow", message, $"Plan the write instead. {RehearsalPolicy.CopyDoor}")]);
            }
            var detail = outcome.Reason ?? "Rehearsal was refused before opening any transaction.";
            throw BridgeOperationExceptions.Conflict(detail, [BridgeOperationExceptions.Issue("$", "RehearsalRefused", detail, "Resolve the rehearsal precondition and retry.")]);
        }
        return execution.Value!;
    }

    internal static DuctAssignFanResult AssignDuctFanCore(DuctAssignFanRequest request, ProjectDocument activeDocument, ModelWrite scope, CancellationToken cancellationToken) =>
        AssignDuctFan(request, activeDocument, false, scope, cancellationToken);

    internal static DuctAssignFanResult PreviewAssignDuctFanCore(DuctAssignFanRequest request, ProjectDocument activeDocument, TransactRead scope, CancellationToken cancellationToken) =>
        AssignDuctFan(request, activeDocument, true, scope, cancellationToken);

    private static DuctAssignFanResult AssignDuctFan(DuctAssignFanRequest request, ProjectDocument activeDocument, bool preview, OperationScope scope, CancellationToken cancellationToken) {
        var document = activeDocument.Value;
        if (document.IsReadOnly)
            throw BridgeOperationExceptions.Conflict("The active project document is read-only.",
                [BridgeOperationExceptions.Issue("$", "DuctsDocumentReadOnly", "The active project document is read-only.", "Open a writable project document and retry.")]);
        try {
            if (!preview) return Lib.Mep.DuctFanAssigner.Assign(document, request, false, scope, cancellationToken);
            if (Lib.Mep.DuctWritePreflight.Refusal(document, request) is { } guard)
                return Lib.Mep.DuctFanAssigner.RefusedResult(document, request, true, guard);
            var execution = Lib.Mep.DuctFanAssigner.Rehearse(document, request, new RehearsalRunSpec(
                "ducts.assign-fan.preview", Lib.Mep.DuctFanAssigner.ComputeRecipeSha(request),
                Scope: (TransactRead)scope, CancellationToken: cancellationToken));
            return UnwrapRehearsalPreview(document, execution, [request.SystemId, request.UnitId], cancellationToken);
        } catch (BridgeOperationException) { throw; }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex) {
            Serilog.Log.Error(ex, "ducts.assign-fan failed outside its guards");
            throw BridgeOperationExceptions.Unexpected("DuctsAssignFanException", ex, "Run ducts.assign-fan.preview and read its refusal, then retry.");
        }
    }

    internal static DuctTablesData GetDuctTablesCore(DuctTablesRequest request) {
        try {
            return AshraeTables.Read(AshraeTables.DefaultFolder, request.Ids);
        } catch (DirectoryNotFoundException ex) {
            throw BridgeOperationExceptions.Conflict(
                ex.Message,
                [BridgeOperationExceptions.Issue(
                    "$",
                    "AshraeTablesMissing",
                    ex.Message,
                    "Install Revit's ASHRAE duct fitting tables (they ship with Revit 2025) and retry.")]);
        }
    }

    internal static RoomsTraceData GetRoomsTraceCore(RoomsTraceRequest request, ProjectDocument activeDocument) =>
        RunTakeoff(activeDocument.Value, document => Rooms.Trace(document, request));

    internal static RoomsPartitionResult PartitionRoomsCore(RoomsPartitionRequest request, ProjectDocument activeDocument,
        ModelWrite scope, CancellationToken cancellationToken) =>
        RunTakeoff(activeDocument.Value, document => Rooms.Partition(document, request, cancellationToken), opensOwnTransaction: true);

    internal static RoomsDrawResult DrawRoomCore(RoomsDrawRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        RunTakeoff(activeDocument.Value, (document) => Rooms.Draw(document, request), "Pe Draw Room Region");

    internal static RoomsWriteReceipt WriteRoomsCore(RoomsWriteRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        RunTakeoff(activeDocument.Value, document => Rooms.Write(document, request), opensOwnTransaction: true);

    internal static RoomsMergeResult MergeRoomsCore(RoomsMergeRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        RunTakeoff(activeDocument.Value, (document) => Rooms.Merge(document, request), "Pe Merge Room Regions");

    internal static Task<ParametersServiceCacheData> RefreshParametersServiceCacheCore(NoRequest _, SessionWrite scope) =>
        ParametersServiceCache.RefreshAsync();

    internal static RibbonCommandListData ListRibbonCommands(RibbonCommandListRequest request, RevitDocument activeDocument) =>
        Ui.Ribbon.ListCommands(RequireUi(activeDocument.Value, "window for ribbon commands").Application, request.MaxRows);

    internal static RibbonCommandPostData PostRibbonCommand(RibbonCommandPostRequest request, RevitDocument activeDocument, Handoff scope) {
        var uiApp = RequireUi(activeDocument.Value, "window for ribbon commands").Application;
        var (id, refusal) = Ui.Ribbon.ResolvePostableCommand(uiApp, request.CommandId);
        if (id is null) throw RibbonCommandUnavailable(refusal?.Message ?? "This ribbon command is unavailable.");

        scope.Post(() => {
            var (posted, error) = Lib.Commands.Post(uiApp, id);
            if (!posted) throw RibbonCommandUnavailable(error?.Message ?? "Revit could not post that command.");
        });
        return new RibbonCommandPostData(request.CommandId);
    }

    internal static RevitRecentViewsData GetRecentViews(NoRequest request, RevitDocument activeDocument) {
        var document = activeDocument.Value;
        var ui = RequireUi(document, "window for recent views");
        return new(MruViewBuffer.Instance.GetMruOrderedViews(ui.Application)
            .Where(view => view.Document.Equals(document) && !view.IsTemplate)
            .Select(view => new RevitRecentView(view.Id.Value(), view.Title, view.ViewType.ToString()))
            .ToList());
    }

    internal static RevitNavigateData NavigateCore(RevitNavigateRequest request, RevitDocument activeDocument, Navigate scope) {
        request.Validate();
        var ui = RequireUi(activeDocument.Value, "window to navigate");
        var targets = activeDocument.Value.ResolveShowTargets(request.ElementIds ?? []);
        if (targets.Issues.Count > 0 || targets.Missing.Count > 0)
            throw BridgeOperationExceptions.BadRequest("One or more requested elements are unavailable in the active document.");
        if (request.ViewId is { } id) {
            if (activeDocument.Value.GetElement(id.ToElementId()) is not View { IsTemplate: false } view)
                throw BridgeOperationExceptions.BadRequest($"View {id} is unavailable in the active document.");
            if (ui.ActiveView.Id != view.Id) ui.ActiveView = view;
        }
        if (request.ElementIds is not null) ui.Selection.SetElementIds(targets.Resolved);
        return new(ui.ActiveView.Id.Value(), ui.Selection.GetElementIds().Select(id => id.Value()).ToArray());
    }

    internal static RevitPlaceFamilyData PlaceFamilyCore(RevitPlaceFamilyRequest request, ProjectDocument activeDocument, ModelWrite scope) {
        var ui = RequireUi(activeDocument.Value, "window to place a family type");
        if (request.SymbolId is <= 0 or > 9007199254740991L ||
            activeDocument.Value.GetElement(request.SymbolId.ToElementId()) is not FamilySymbol symbol)
            throw BridgeOperationExceptions.BadRequest("symbolId must name a family type in the active project.");
        if (!ui.CanPlaceElementType(symbol))
            throw BridgeOperationExceptions.Conflict("Revit cannot place this family type interactively.");
        if (!symbol.IsActive) {
            using var transaction = DocumentTx.Begin(activeDocument.Value, "Activate family type", DocumentTx.RejectErrors);
            symbol.Activate();
            _ = transaction.Commit();
        }
        try {
            ui.PostRequestForElementTypePlacement(symbol);
        } catch (Exception error) when (error is Autodesk.Revit.Exceptions.ArgumentException or Autodesk.Revit.Exceptions.InvalidOperationException) {
            throw BridgeOperationExceptions.Conflict(error.Message);
        }
        return new(request.SymbolId);
    }

    private static BridgeOperationException RibbonCommandUnavailable(string message) =>
        BridgeOperationExceptions.Conflict(message,
            [BridgeOperationExceptions.Issue("$.commandId", "RibbonCommandUnavailable", message, null)]);

    private static T RunTakeoff<T>(DbDocument document, Func<DbDocument, T> run, string? transactionName = null,
        bool opensOwnTransaction = false) {
        var writes = transactionName != null || opensOwnTransaction;
        if (writes && document.IsReadOnly)
            throw BridgeOperationExceptions.Conflict(
                "The active project document is read-only.",
                [BridgeOperationExceptions.Issue(
                    "$",
                    "TakeoffDocumentReadOnly",
                    "The active project document is read-only.",
                    "Open a writable project document and retry.")]);

        try {
            if (transactionName == null)
                return run(document);

            using var transaction = DocumentTx.Begin(document, transactionName, DocumentTx.RejectErrors, [document.ProjectInformation.Id]);
            var result = run(document);
            _ = transaction.Commit();
            return result;
        } catch (BridgeOperationException) {
            throw;
        } catch (RoomsViewMissingException ex) {
            throw BridgeOperationExceptions.BadRequest(ex.Message,
                [BridgeOperationExceptions.Issue("$.view", "RoomsViewMissing", ex.Message, "Choose a plan view in this document.")]);
        } catch (RoomsTraceUnavailableException ex) {
            throw BridgeOperationExceptions.Conflict(ex.Message,
                [BridgeOperationExceptions.Issue("$.view", ex.Unpartitioned ? "RoomsUnpartitioned" : "RoomsTraceMissing",
                    ex.Message, ex.Unpartitioned ? "Partition the view to create a trace." : "Look up the trace on the machine that ran partition, or partition again.")]);
        } catch (System.InvalidOperationException ex) when (writes) {
            throw BridgeOperationExceptions.Conflict(
                ex.Message,
                [BridgeOperationExceptions.Issue("$", "TakeoffRefused", ex.Message, "Fix what the message names, then retry.")]);
        } catch (Exception ex) when (ex is not OperationCanceledException) {
            throw BridgeOperationExceptions.Unexpected(
                "TakeoffOperationException",
                ex,
                "Verify the active project and request, then retry.");
        }
    }

    private static T WithOperationErrors<T>(
        string issueCode,
        Func<T> operation,
        string suggestion = "Verify the active document is a project document and retry.",
        bool preserveBridgeRefusals = false
    ) {
        try {
            return operation();
        } catch (BridgeOperationException) when (preserveBridgeRefusals) {
            throw;
        } catch (Exception ex) {
            throw BridgeOperationExceptions.Unexpected(issueCode, ex, suggestion);
        }
    }

    internal static LoadedFamiliesCatalogData GetLoadedFamiliesCatalogCore(LoadedFamiliesCatalogRequest request, RevitDocument doc) =>
        WithOperationErrors("LoadedFamiliesCatalogException",
            () => LoadedFamiliesCatalogCollector.Collect(doc.Value, request.Filter, request.Projection, request.Budget));

    internal static ScheduleCatalogData GetScheduleCatalogCore(ScheduleCatalogRequest request, RevitDocument doc) =>
        WithOperationErrors("ScheduleCatalogException", () => ScheduleCatalogCollector.Collect(doc.Value, request, DocShadow.For(doc.Value)));

    internal static ProjectBrowserData GetProjectBrowserCore(ProjectBrowserRequest request, RevitDocument doc) =>
        WithOperationErrors("ProjectBrowserException", () => ProjectBrowserCollector.Collect(doc.Value, request, DocShadow.For(doc.Value)));

    internal static ProjectIndexData GetProjectIndexCore(ProjectIndexRequest request, RevitDocument doc) =>
        WithOperationErrors("ProjectIndexException", () => ProjectIndexCollector.Collect(doc.Value, request, DocShadow.For(doc.Value)));

    internal static ScheduleQueryData GetScheduleQueryCore(ScheduleQueryRequest request, RevitDocument activeDocument) {
        var document = activeDocument.Value;
        var current = request.Query?.Kind == ScheduleQueryKind.CurrentActiveView;
        var schedule = UiFor(document, current, "active view")?.ActiveView as ViewSchedule;
        static BridgeOperationException Refuse(string code, string message) => BridgeOperationExceptions.Conflict(message,
            [BridgeOperationExceptions.Issue("$.query.kind", code, message, "Open a non-template schedule view and retry.")]);
        if (current) {
            if (schedule is null) throw Refuse("ScheduleActiveViewRequired", "Active view is not a schedule view.");
            if (schedule.IsTemplate || !document.TryGetUserSchedule(schedule.Id, out _))
                throw Refuse("ScheduleProjectionActiveViewRequired", "Active view is not a supported non-template schedule view.");
        }
        return WithOperationErrors("ScheduleQueryException", () => ScheduleQueryCollector.Collect(document, request.Query, schedule));
    }

    internal static LoadedFamiliesMatrixData GetLoadedFamiliesMatrixCore(LoadedFamiliesMatrixRequest request, RevitDocument activeDocument, TransactRead scope, CancellationToken cancellationToken) {
        var filter = ValidateMatrixFilter(request);
        var document = activeDocument.Value;

        try {
            if (request.Phase == LoadedFamiliesReadPhase.Check) {
                if (request.Since is not { } since)
                    throw new ArgumentException("A Check read requires since.");
                return new LoadedFamiliesMatrixData([], [], Relevance: FamiliesRelevance.Check(document, since.ToSdk()));
            }
            var cache = DocShadow.For(document);
            if (request.Phase == LoadedFamiliesReadPhase.Prepare)
                return document.PrepareFamilyRead(filter, cache);
            if (request.Phase == LoadedFamiliesReadPhase.Extract) {
                if (request.FamilyId is not { } familyId)
                    throw new ArgumentException("An Extract read requires familyId.");
                var dialogs = new List<(bool IsError, string Message)>();
                var extracted = RevitDialogs.NoModal(dialogs, () => document.ReadLoadedFamilySnapshot(familyId, cache));
                return extracted with {
                    AuthoredSnapshots = extracted.AuthoredSnapshots is { } authored
                        ? [.. authored.Select(record => record with { Issues = [.. record.Issues, .. DialogIssues(dialogs)] })]
                        : null
                };
            }
            return ReadLoadedFamiliesMatrix(document, filter, request.Budget, request.IncludeTempPlacement,
                request.Snapshots is { } snapshots ? document.WithFamilySnapshots(snapshots, cache) : cache, cancellationToken);
        } catch (OperationCanceledException) {
            throw;
        } catch (Exception ex) {
            throw BridgeOperationExceptions.Unexpected(
                "LoadedFamiliesMatrixException",
                ex,
                "Verify the active document is a project document and retry."
            );
        }
    }

    internal static LoadedFamiliesMatrixData ReadLoadedFamiliesMatrix(Autodesk.Revit.DB.Document document, LoadedFamiliesFilter? filter,
        RevitDataOutputBudget? budget, bool includeTempPlacement, Pe.Revit.DocumentData.Families.Extraction.IFamilySnapshotCache? snapshotCache,
        CancellationToken cancellationToken = default) {
        var dialogs = new List<(bool IsError, string Message)>();
        var data = RevitDialogs.NoModal(dialogs, () => LoadedFamiliesMatrixCollector.Collect(document, filter,
            budget: budget, includeTempPlacement: includeTempPlacement, snapshotCache: snapshotCache, cancellationToken: cancellationToken));
        return data with { Issues = [.. data.Issues, .. DialogIssues(dialogs)] };
    }

    private static IEnumerable<RevitDataIssue> DialogIssues(IEnumerable<(bool IsError, string Message)> dialogs) =>
        dialogs.Select(d => new RevitDataIssue("RevitDialogAnswered", RevitDataIssueSeverity.Warning, d.Message));

    internal static ScheduleApplyData ApplyScheduleCore(ScheduleApplyRequest request, RevitDocument activeDocument, ModelWrite scope) {
        var document = activeDocument.Value;
        if (request.Table is null)
            throw BridgeOperationExceptions.BadRequest("'table' is required.");

        if (!request.DryRun && document.IsReadOnly)
            throw ReadOnly("ScheduleApplyDocumentReadOnly", "Open a writable project document and retry, or use dryRun=true.");

        try {
            using var transaction = DocumentTx.Begin(document, "Pe Apply Schedule", DocumentTx.RejectErrors);
            var warnings = new List<string>();

            var result = DataTableEngine.Apply(document, request.Table, warnings);
            var schedule = (ViewSchedule)document.GetElement(result.Table!.ScheduleId.ToElementId());

            if (request.Placement != null)
                result = result with { Placement = DataTableEngine.Place(document, schedule, request.Placement) };

            if (!request.DryRun)
                _ = transaction.Commit();

            return result with { DryRun = request.DryRun };
        } catch (BridgeOperationException) {
            throw;
        } catch (ArgumentException ex) {
            throw BridgeOperationExceptions.BadRequest(ex.Message);
        } catch (Exception ex) {
            throw BridgeOperationExceptions.Unexpected(
                "ScheduleApplyException",
                ex,
                "Verify the active document is a writable project document and the spec references valid sheets/columns, then retry.");
        }
    }

    internal static DataTableDetailData GetDataTablesCore(DataTableDetailRequest request, RevitDocument activeDocument) {
        var document = activeDocument.Value;
        return WithOperationErrors("DataTableDetailException",
            () => DataTableEngine.CollectAll(document, request));
    }

    internal static ParameterLinksData GetParameterLinksCore(ParameterLinksDetailRequest request, ProjectDocument activeDocument) {
        var document = activeDocument.Value;
        return ParameterLinksService.Instance.Detail(document, request.IncludeEvaluation);
    }

    internal static ParameterLinksData ApplyParameterLinksCore(ParameterLinksApplyRequest request, ProjectDocument activeDocument, ModelWrite scope) =>
        ApplyParameterLinks(request, activeDocument, false);

    internal static ParameterLinksData PreviewParameterLinksCore(ParameterLinksApplyRequest request, ProjectDocument activeDocument) =>
        ApplyParameterLinks(request, activeDocument, true);

    private static ParameterLinksData ApplyParameterLinks(ParameterLinksApplyRequest request, ProjectDocument activeDocument, bool preview) {
        var document = activeDocument.Value;
        if (!preview && document.IsReadOnly)
            throw ReadOnly("ParameterLinksDocumentReadOnly", "Open a writable project document and retry, or preview with revit.apply.parameter-links.preview.");
        return WithOperationErrors("ParameterLinksApplyException", () => ParameterLinksService.Instance.Apply(document, request, preview),
            "Inspect revit.detail.parameter-links issues, verify the active project is writable, and retry.", preserveBridgeRefusals: true);
    }

    private static BridgeOperationException ReadOnly(string code, string suggestion) {
        const string message = "Active document is read-only.";
        return BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue("$", code, message, suggestion)]);
    }

    internal static ElementContextQueryData GetElementContextQueryCore(
        ElementContextQueryRequest request,
        RevitDocument activeDocument
    ) {
        var document = activeDocument.Value;
        var readsSelection = (request.Query?.Kind ?? ElementContextQueryKind.CurrentSelection) == ElementContextQueryKind.CurrentSelection;
        var ui = UiFor(document, readsSelection, "selection");

        return WithOperationErrors("ElementContextQueryException",
            () => ElementContextCollector.Collect(document, request.Query, SelectionOf(ui)),
            "Verify a Revit document is active and retry.");
    }

    internal static ElectricalCircuitsCatalogData GetElectricalRoster(ElectricalCircuitsCatalogRequest request, RevitDocument document) =>
        WithOperationErrors("ElectricalCircuitsCatalogException", () => ElectricalCircuitsCatalogCollector.Collect(
            document.Value, request.Filter, (request.Options ?? new()) with { IncludeNearbyProxyContext = false }));

    private sealed record TemporaryAcquisitionRecord(string AcquisitionId, string HandleId, TemporaryDocumentRef Ref, string Purpose);
    private static readonly ConcurrentDictionary<string, TemporaryAcquisitionRecord> TemporaryAcquisitions = new(StringComparer.Ordinal);

    internal static TemporaryDocumentData AcquireTemporaryFamily(TemporaryFamilyAcquireRequest request, ProjectDocument source, SessionWrite scope) {
        var tracker = DocumentTrackerAccessor.Current ?? throw new InvalidOperationException("Document tracker is unavailable.");
        var custody = DocumentTrackerAccessor.TemporaryDocuments ?? throw new InvalidOperationException("Temporary document custody store is unavailable.");
        if (TemporaryAcquisitions.TryGetValue(request.AcquisitionId, out var existing))
            return BuildTemporaryStatus(custody, tracker, existing);

        var document = source.Value;
        var sourceKey = document.DocumentKeyId();
        var family = document.GetElement(request.FamilyId.ToElementId()) as Family
            ?? throw new InvalidOperationException("Loaded family was not found in the selected project.");
        var diagnostics = new List<(bool IsError, string Message)>();
        var editor = document.OpenFamilyForEdit(family, diagnostics);
        (tracker as UiDocumentTracker)?.SyncWithUiApplication(RevitUiSession.CurrentUIApplication);
        var tracked = tracker.TryGet(editor) ?? throw new InvalidOperationException("Opened family document could not be tracked.");
        var purpose = $"{sourceKey}:{request.FamilyId}";
        var info = custody.Acquire(editor, purpose, acquiredRevision: tracked.Fence.RevisionSequence);
        var docRef = new TemporaryDocumentRef(tracked.Key.Id, tracked.Fence.ToWireFence());
        var record = new TemporaryAcquisitionRecord(request.AcquisitionId, info.HandleId, docRef, purpose);
        TemporaryAcquisitions[request.AcquisitionId] = record;
        return BuildTemporaryStatus(custody, tracker, record);
    }

    internal static TemporaryDocumentData ReleaseTemporaryDocument(TemporaryDocumentReleaseRequest request, SessionWrite scope) {
        var act = ResolveTemporaryRelease(request);
        var tracker = DocumentTrackerAccessor.Current ?? throw new InvalidOperationException("Document tracker is unavailable.");
        var custody = DocumentTrackerAccessor.TemporaryDocuments ?? throw new InvalidOperationException("Temporary document custody store is unavailable.");
        if (!TemporaryAcquisitions.TryGetValue(request.AcquisitionId, out var record))
            throw DocumentActRefused("not-found", "Temporary acquisition was not found.");
        var current = tracker.TryGet(act.Key);
        var currentRev = current?.Fence.RevisionSequence;
        var result = custody.TryRelease(record.HandleId, request.Discard, currentRev, closeIfOpen: true);
        if (!result.Released) {
            var code = result.ErrorCode ?? PeSdk.Public.Wire.PeErrorCodes.TempDocRecoveryRequired;
            var message = result.ErrorMessage ?? "Temporary document release was refused.";
            throw BridgeOperationExceptions.Conflict(message,
                [BridgeOperationExceptions.Issue("$", code, message, null)]);
        }
        _ = TemporaryAcquisitions.TryRemove(request.AcquisitionId, out _);
        return new TemporaryDocumentData(request.AcquisitionId, "released", null, record.HandleId, null, "released");
    }

    internal static TemporaryDocumentData TemporaryDocumentStatus(TemporaryDocumentStatusRequest request) {
        var tracker = DocumentTrackerAccessor.Current ?? throw new InvalidOperationException("Document tracker is unavailable.");
        var custody = DocumentTrackerAccessor.TemporaryDocuments ?? throw new InvalidOperationException("Temporary document custody store is unavailable.");
        return TemporaryAcquisitions.TryGetValue(request.AcquisitionId, out var record)
            ? BuildTemporaryStatus(custody, tracker, record)
            : new TemporaryDocumentData(request.AcquisitionId, "unknown", null, request.AcquisitionId, "Temporary acquisition is not tracked.", null);
    }

    internal static BridgeOperationException DocumentActRefused(string code, string? message = null) {
        message ??= code switch {
            "not-found" or "document-closed" => "The selected document key is closed.",
            "ambiguous" => "The selected document key names multiple open documents.",
            "linked-read-only" => "The selected document is a loaded link; it is read-only through its host.",
            _ => "The selected document no longer has the requested execution fence."
        };
        return BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue("$", code, message, null)]);
    }

    internal static TemporaryDocumentRef ResolveTemporaryRelease(TemporaryDocumentReleaseRequest request) {
        var expected = request.ExpectedFence;
        if (expected?.Fence is not { } fence)
            throw DocumentActRefused("stale-fence");
        var tracker = DocumentTrackerAccessor.Current ?? throw new InvalidOperationException("Document tracker is unavailable.");
        (tracker as UiDocumentTracker)?.SyncWithUiApplication(RevitUiSession.CurrentUIApplication);
        var tracked = tracker.TryGet(expected.Key);
        if (tracked is null)
            throw DocumentActRefused("not-found");
        if (tracked.Fence.ToWireFence() != fence
            || !TemporaryAcquisitions.TryGetValue(request.AcquisitionId, out var record)
            || record.Ref != expected)
            throw DocumentActRefused("stale-fence");
        var resolution = tracker.ResolveActTarget(RevitUiSession.CurrentUIApplication, tracked.Key.Id, tracked.Fence);
        if (!resolution.Resolved || resolution.Document is null)
            throw DocumentActRefused("document-closed", resolution.Error?.Message);
        return expected;
    }

    private static TemporaryDocumentData BuildTemporaryStatus(
        OwnedTemporaryDocuments custody,
        IUiDocumentTracker tracker,
        TemporaryAcquisitionRecord record) {
        var info = custody.GetStatus().Documents.FirstOrDefault(item => item.HandleId == record.HandleId);
        if (info is null)
            return new TemporaryDocumentData(record.AcquisitionId, "released", null, record.HandleId, null, "released");
        var tracked = tracker.TryGet(record.Ref.Key);
        var act = tracked is not null && tracked.Fence.ToWireFence() == record.Ref.Fence ? record.Ref : null;
        return new TemporaryDocumentData(
            record.AcquisitionId,
            info.CustodyState,
            act,
            record.HandleId,
            info.LastCloseError,
            info.CustodyState);
    }

    internal static FamilyOpenData OpenFamilyCore(FamilyOpenRequest request, ProjectDocument activeDocument, SessionWrite scope) {
        var document = activeDocument.Value;
        var uiApp = RevitUiSession.CurrentUIApplication;

        var family = request.FamilyId is { } familyId
            ? document.GetElement(familyId.ToElementId()) as Family
            : null;
        if (family == null && !string.IsNullOrWhiteSpace(request.FamilyName)) {
            family = new FilteredElementCollector(document)
                .OfClass(typeof(Family))
                .Cast<Family>()
                .FirstOrDefault(f => string.Equals(f.Name, request.FamilyName!.Trim(),
                    StringComparison.OrdinalIgnoreCase));
        }

        if (family is null)
            throw BridgeOperationExceptions.BadRequest("Family not found in the active project.",
                [BridgeOperationExceptions.Issue("$.familyId", "FamilyNotFound", "No loaded family matched the given familyId/familyName.",
                    "Pass a familyId or familyName from revit.catalog.loaded-families.")]);

        var scratchDir = Path.Combine(ProductRuntimeLayout.Current.ScratchPath, "pe-family-editor");
        var projectDir = Path.Combine(scratchDir, document.DocumentKeyId().GetHashCode().ToString("x8"));
        var fileName = family.Name + ".rfa";
        if (uiApp.GetOpenDocuments().FirstOrDefault(open => open.PathName.StartsWith(projectDir, StringComparison.OrdinalIgnoreCase)
                && open.PathName.EndsWith(Path.DirectorySeparatorChar + fileName, StringComparison.OrdinalIgnoreCase)) is { } scratch)
            return BringFamilyForward(uiApp, scratch, family.Name);

        var (familyDocument, wasOpen) = document.EditFamilyOrFindOpen(family);
        if (wasOpen) return BringFamilyForward(uiApp, familyDocument, family.Name);
        var scratchPath = Path.Combine(projectDir, Guid.NewGuid().ToString("N"), fileName);
        string? older;
        try {
            _ = Directory.CreateDirectory(Path.GetDirectoryName(scratchPath)!);
            older = Directory.EnumerateFiles(scratchDir, fileName, SearchOption.AllDirectories).OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault();
            familyDocument.SaveAs(scratchPath);
        } finally {
            _ = familyDocument.Close(false);
        }

        var opened = OpenLocalRevitDocument(uiApp, scratchPath);
        return new FamilyOpenData(family.Name, opened.Title, scratchPath, $"Opened a new copy of '{family.Name}' from the project."
            + (older is null ? "" : $" An earlier scratch file of a family with this name is kept at {older}; it may hold an older state or another project's family."));
    }

    private static FamilyOpenData BringFamilyForward(UIApplication uiApp, Autodesk.Revit.DB.Document open, string familyName) {
        var why = "it has no file path, which Revit needs for that";
        if (!open.Equals(uiApp.GetActiveDocument()) && open.PathName.Length > 0)
            try { why = $"Revit shows '{uiApp.OpenAndActivateDocument(open.PathName).Document.Title}' instead"; } catch (Exception ex) { why = ex.Message; }
        if (!open.Equals(uiApp.GetActiveDocument()))
            throw BridgeOperationExceptions.Conflict($"'{familyName}' is already open in Revit as '{open.Title}', but it could not be brought forward: {why}. Its unsaved changes are untouched.");
        return new FamilyOpenData(familyName, open.Title, open.PathName, $"'{familyName}' was already open. It is in front now, with its unsaved changes.");
    }

    private static DbDocument OpenLocalRevitDocument(UIApplication uiApp, string path) {
        if (!File.Exists(path)) {
            var message = $"Document path does not exist: {path}";
            throw BridgeOperationExceptions.BadRequest(message,
                [BridgeOperationExceptions.Issue("$.path", "DocumentPathNotFound", message, "Pass an existing local .rvt, .rfa, or .rte path.")]);
        }
        try {
            var modelPath = ModelPathUtils.ConvertUserVisiblePathToModelPath(path);
            return uiApp.OpenAndActivateDocument(modelPath, new OpenOptions(), false).Document;
        } catch (Exception ex) when (ex is InvalidOperationException or OperationCanceledException) {
            throw BridgeOperationExceptions.Conflict($"Revit could not open document: {path}",
                [BridgeOperationExceptions.Issue("$.path", "FamilyOpenFailed", ex.Message,
                    "Verify Revit is idle, no modal dialog or transaction is active, and the model can be opened manually.")]);
        } catch (Exception ex) {
            throw BridgeOperationExceptions.Unexpected("FamilyOpenException", ex, "Verify the path points to a supported local Revit document and retry.");
        }
    }

    internal static RevitAgentContextSummaryData GetRevitAgentContextSummaryCore(NoRequest _, RevitDocument doc) =>
        WithOperationErrors("RevitAgentContextSummaryException", () => {
            var ui = ActiveUi(doc.Value);
            return RevitAgentContextCollector.CollectSummary(doc.Value, CreateDocumentSummary(doc.Value, ui?.Document),
                CreateDocumentSessionContext(), ui?.ActiveView, SelectionOf(ui));
        }, "Verify a Revit document is active and retry.", preserveBridgeRefusals: true);

    internal static RevitAgentContextResolveData ResolveRevitAgentContextCore(RevitAgentContextResolveRequest request, RevitDocument doc) =>
        WithOperationErrors("RevitAgentContextResolveException", () => {
            var ui = ActiveUi(doc.Value);
            return RevitAgentContextCollector.Resolve(doc.Value, ui?.ActiveView, SelectionOf(ui), request);
        }, "Verify a Revit document is active and retry.");

    internal static FamilyInstanceReferencesData ResolveFamilyInstancesCore(FamilyInstanceReferencesRequest request, ProjectDocument document) =>
        document.Value.ResolveFamilyInstances(request);

    internal static UnitValueResolveData ResolveUnitValueCore(UnitValueResolveRequest request, RevitDocument document) =>
        UnitValueResolver.Resolve(document.Value, request);

    internal static RevitAgentViewRenderingStateData GetRevitAgentViewRenderingStateCore(
        RevitAgentViewRenderingStateRequest request,
        RevitDocument activeDocument
    ) {
        var document = activeDocument.Value;
        var ui = UiFor(document, request.Scope == RevitAgentViewRenderingScope.ActiveView, "active view");
        return WithOperationErrors("RevitAgentViewRenderingStateException",
            () => RevitAgentContextCollector.CollectViewRenderingState(document, ui?.ActiveView, request),
            "Verify a project document and inspectable view are available, then retry.");
    }

    internal static RevitViewImageData GetRevitViewImageCore(RevitViewImageRequest request, RevitDocument activeDocument) =>
        CaptureView(request, activeDocument.Value, null);

    internal static RevitViewImageData GetFocusedViewImageCore(RevitViewImageRequest request, RevitDocument activeDocument, SessionWrite scope) =>
        CaptureView(request, activeDocument.Value, scope);

    private static RevitViewImageData CaptureView(RevitViewImageRequest request, DbDocument document, SessionWrite? scope) {
        var pixelSize = request.PixelSize > 0 ? request.PixelSize : 1500;
        var marginPercent = request.MarginPercent > 0 ? request.MarginPercent : 8;
        var resolved = ResolveCaptureTarget(document, request.Target);

        if (resolved is ViewSchedule schedule) {
            var (sheet, instance) = ResolveScheduleplacement(document, schedule, request.Target?.OnSheet);
            return WithOperationErrors("ViewImageExportException",
                () => RevitViewImageExporter.ExportSheetedSchedule(
                    document, sheet, instance, marginPercent, pixelSize, scope),
                "Schedule capture exports its sheet and crops to the placement; verify the sheet exports normally.");
        }

        if (resolved is not View { IsTemplate: false } view) throw CaptureTargetError();

        if (request.Focus is { Selection: true } && request.Focus.ElementIds is not { Count: > 0 })
            request = request with { Focus = request.Focus with {
                ElementIds = SelectionOf(RequireUi(document, "selection"))!.Select(id => id.Value()).ToList()
            } };
        if (scope is not null && request.Focus?.ElementIds is { Count: > 0 } requestedIds
            && requestedIds.All(id => document.GetElement(id.ToElementId())?.get_BoundingBox(view) is null))
            return RevitViewImageExporter.Refused(document, view,
                RevitViewImageExporter.ReadNotDrawn(document, view, requestedIds));
        var focusBox = ResolveFocusBox(document, view, request.Focus);
        if (focusBox is not null && scope is null)
            throw BridgeOperationExceptions.BadRequest(
                "revit.context.view-image changes nothing, so it cannot crop to a focus.",
                [BridgeOperationExceptions.Issue("$.focus", "FocusNeedsSessionWrite",
                    "A focused capture commits a temporary crop.", "Call revit.context.view-image.focus with the same request.")]);
        return WithOperationErrors("ViewImageExportException",
            () => focusBox is null
                ? RevitViewImageExporter.Export(document, view, pixelSize)
                : RevitViewImageExporter.ExportFocused(
                    document, view, focusBox, marginPercent, pixelSize, scope!, request.Focus?.ElementIds),
            "Verify the view is a graphical view or sheet that Revit can export as an image, then retry.");
    }

    internal static RevitShowElementsData ShowElementsCore(RevitShowElementsRequest request, RevitDocument activeDocument, SessionWrite scope) {
        var document = activeDocument.Value;
        var requested = (request.ElementIds ?? []).Distinct().ToList();
        if (requested.Count == 0)
            throw BridgeOperationExceptions.BadRequest("Name at least one element.",
                [BridgeOperationExceptions.Issue("$.elementIds", "ElementIdsEmpty", "elementIds is empty.",
                    "Pass element ids from a handle-returning op such as revit.context.visible-summary.")]);

        var ui = RequireUi(document, "window to show elements in");
        var view = request.ViewId is { } viewId ? document.GetElement(viewId.ToElementId()) as View : null;
        if (request.ViewId is not null && view is null or { IsTemplate: true } or ViewSchedule)
            throw BridgeOperationExceptions.Conflict("The view cannot show elements.",
                [BridgeOperationExceptions.Issue("$.viewId", "ViewNotGraphical",
                    $"{request.ViewId} is not a graphical, non-template view in '{document.Title}'.",
                    "Omit viewId for the active view, or pass a plan, section, 3D view, or sheet id.")]);

        if (request.ExpectedUniqueIds?.Keys.Except(requested).Any() == true)
            throw BridgeOperationExceptions.BadRequest("Expected identities must name requested IDs.",
                [BridgeOperationExceptions.Issue("$.expectedUniqueIds", "UnexpectedIdentity", "An expected identity names an ID outside elementIds.", "Pair each expected UniqueId with its requested element ID.")]);
        var resolved = document.ResolveShowTargets(requested, request.ExpectedUniqueIds);
        var ids = resolved.Resolved;
        var shown = new List<long>();
        var boxedIds = new List<long>();
        var hidden = new List<long>();
        var issues = resolved.Issues;
        RevitShowElementsData Answer(View target, string message) {
            var selected = ui.Selection.GetElementIds().Select(id => id.Value()).ToHashSet();
            issues.AddRange(shown.Where(id => !selected.Contains(id)).Select(id =>
                new RevitShowElementsIssue(id, "SelectionUnavailable", "Revit did not retain this target in the current selection.")));
            shown = shown.Where(selected.Contains).ToList();
            return new(shown, resolved.Missing, target.Id.Value(), target.Name, message,
                boxedIds, hidden, resolved.IdentityVerified, issues,
                new Lens(LensBasis.UserView, target.Id.Value()), RevitViewImageExporter.ReadHidden(document, target));
        }
        if (ids.Count == 0) return Answer(ui.ActiveView, "No requested target could be resolved; selection and view were left as they were.");
        string note;
        View target;
        try {
            if (request.SelectOnly) {
                ui.Selection.SetElementIds(ids);
                shown = ids.Select(id => id.Value()).ToList();
                target = ui.ActiveView;
                note = $"Selected {shown.Count}; '{target.Name}' left as it was.";
            } else if (view != null) {
                var box = ui.SelectAndZoom(ids, view);
                shown = ids.Select(id => id.Value()).ToList();
                target = ui.ActiveView;
                note = box is null
                    ? $"Selected {shown.Count}; none has a bounding box, so '{target.Name}' did not zoom."
                    : $"Selected {shown.Count} and zoomed '{target.Name}' to them.";
            } else {
                var boxed = ui.BoxInThreeD(ids);
                issues.AddRange(boxed.Issues);
                if (boxed.View is null) return Answer(ui.ActiveView, "Selection Box unavailable; no target has model geometry. Selection and view were left as they were.");
                target = boxed.View;
                shown = boxed.BoxedIds.Select(id => id.Value()).ToList();
                boxedIds = [..shown];
                hidden = boxed.HiddenIds.Select(id => id.Value()).ToList();
                note = $"Selected {shown.Count} and boxed '{target.Name}' around them";
                if (boxed.Created) note += "; the document had no {3D} view, so 'Pe 3D' was made";
                if (hidden.Count != 0) note += "; the view still hides some of them (filter, phase, or visibility)";
                note += ".";
            }
        } catch (Exception ex) when (ex is Autodesk.Revit.Exceptions.ApplicationException or InvalidOperationException) {
            var selected = ui.Selection.GetElementIds().ToHashSet();
            shown = ids.Where(selected.Contains).Select(id => id.Value()).ToList();
            issues.AddRange(ids.Select(id => new RevitShowElementsIssue(id.Value(), "ShowElementsRefused", ex.Message)));
            return Answer(ui.ActiveView, "Revit could not complete the action. The selected IDs report the current selection; a committed view edit may remain.");
        }

        if (resolved.Missing.Count != 0) note += $" {resolved.Missing.Count} id(s) not found.";
        return Answer(target, note);
    }

    internal static RevitLensData LensCore(RevitLensRequest request, RevitDocument activeDocument, SessionWrite scope) {
        var document = activeDocument.Value;
        var requested = (request.ElementIds ?? []).Distinct().ToList();
        if (requested.Count == 0)
            throw BridgeOperationExceptions.BadRequest("Name at least one element.",
                [BridgeOperationExceptions.Issue("$.elementIds", "ElementIdsEmpty", "elementIds is empty.",
                    "Pass element ids from a handle-returning op such as revit.context.visible-summary.")]);
        var boxes = requested.Select(id => document.GetElement(id.ToElementId()))
            .Where(e => e is not null and not ElementType)
            .Select(e => e.get_BoundingBox(null))
            .Where(b => b is not null)
            .ToList();
        if (boxes.Count == 0)
            return new RevitLensData(null, null, false, 0,
                "None of the elements has a bounding box to look at. Pass model elements; for a system pass its members.", null, []) {
                Refused = true,
                NotDrawn = requested.Select(id => new RevitViewImageNotDrawn(id,
                    RevitViewImageVisibility.Reasons(document.GetElement(id.ToElementId()) is not null,
                        false, false, false, false, false, false))).ToList()
            };

        var name = string.IsNullOrWhiteSpace(request.Name) ? "Pe lens" : request.Name.Trim();
        var pad = request.PaddingFeet ?? 4.0;
        var view = new FilteredElementCollector(document).OfClass(typeof(View3D)).Cast<View3D>()
            .FirstOrDefault(v => !v.IsTemplate && v.Name == name);
        var created = view is null;
        using var transaction = DocumentTx.Begin(document, $"Lens: {name}", DocumentTx.RejectErrors);
        if (view is null) {
            var family = new FilteredElementCollector(document).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
                .First(x => x.ViewFamily == ViewFamily.ThreeDimensional);
            view = View3D.CreateIsometric(document, family.Id);
            view.Name = name;
            view.ViewTemplateId = ElementId.InvalidElementId;
        }
        view.DetailLevel = ViewDetailLevel.Medium;
        view.DisplayStyle = DisplayStyle.HLR;
        foreach (var (category, _) in RevitViewImageExporter.LensCategories) {
            var id = new ElementId(category);
            try { if (view.CanCategoryBeHidden(id)) view.SetCategoryHidden(id, true); } catch (Autodesk.Revit.Exceptions.ApplicationException) { }
        }
        var margin = new XYZ(pad, pad, pad);
        view.SetSectionBox(new BoundingBoxXYZ {
            Min = new XYZ(boxes.Min(b => b.Min.X), boxes.Min(b => b.Min.Y), boxes.Min(b => b.Min.Z)) - margin,
            Max = new XYZ(boxes.Max(b => b.Max.X), boxes.Max(b => b.Max.Y), boxes.Max(b => b.Max.Z)) + margin,
        });
        view.IsSectionBoxActive = true;
        var kept = transaction.TryCommit();
        _ = OperationMonitor.Raised(kept);
        if (!kept.Committed)
            throw BridgeOperationExceptions.Conflict("Revit did not keep the lens.",
                [BridgeOperationExceptions.Issue("$", "LensRefused", $"The transaction for '{name}' was not committed.",
                    "Close any modal dialog or edit mode in Revit and retry.")]);
        return new RevitLensData(view.Id.Value(), name, created, boxes.Count,
            $"{(created ? "Made" : "Refreshed")} '{name}' boxed around {boxes.Count} element(s); pass viewId {view.Id.Value()} to revit.context.show-elements.",
            new Lens(LensBasis.PeDefault, view.Id.Value()), RevitViewImageExporter.ReadHidden(document, view, HiddenWhy.PeDefault));
    }

    private static BridgeOperationException CaptureTargetError() => BridgeOperationExceptions.Conflict(
        "No exportable view.",
        [
            BridgeOperationExceptions.Issue(
                "$.target",
                "ViewNotExportable",
                "The requested reference is not a graphical view, sheet, viewport, or sheeted schedule (or is a view template).",
                "Pass a view/sheet id or name from the project browser, or activate a graphical view and retry."
            )
        ]
    );

    private static Element? ResolveCaptureTarget(DbDocument document, RevitViewImageTarget? target) {
        Element? element;
        if (target is null || target.Id is null && string.IsNullOrWhiteSpace(target.UniqueId) && string.IsNullOrWhiteSpace(target.Name)) {
            element = RequireUi(document, "active view").ActiveView;
        } else if (target.Id is { } id) {
            element = document.GetElement(id.ToElementId());
        } else if (!string.IsNullOrWhiteSpace(target.UniqueId)) {
            element = document.GetElement(target.UniqueId);
        } else {
            element = FindViewByName(document, target.Name!, target.OnSheet);
        }

        return element switch {
            Viewport viewport => document.GetElement(viewport.ViewId),
            ScheduleSheetInstance instance => document.GetElement(instance.ScheduleId),
            _ => element
        };
    }

    private static View? FindViewByName(DbDocument document, string name, string? onSheet) {
        var views = new FilteredElementCollector(document).OfClass(typeof(View)).Cast<View>()
            .Where(v => !v.IsTemplate).ToList();

        var match = views.OfType<ViewSheet>().FirstOrDefault(s =>
                string.Equals(s.SheetNumber, name, StringComparison.OrdinalIgnoreCase))
            ?? views.FirstOrDefault(v => string.Equals(v.Name, name, StringComparison.OrdinalIgnoreCase));
        if (match is null) {
            var partial = views
                .Where(v => v.Name.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0
                            || v is ViewSheet ps && ps.SheetNumber.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0)
                .ToList();
            if (partial.Count > 1 && !string.IsNullOrWhiteSpace(onSheet)) {
                var sheet = FindSheet(document, onSheet!);
                var placed = sheet?.GetAllPlacedViews();
                if (placed is not null) partial = partial.Where(v => placed.Contains(v.Id)).ToList();
            }

            if (partial.Count > 1) {
                throw BridgeOperationExceptions.Conflict(
                    $"View name '{name}' is ambiguous.",
                    [
                        BridgeOperationExceptions.Issue(
                            "$.target.name",
                            "AmbiguousViewName",
                            $"Matches: {string.Join(", ", partial.Take(8).Select(v => $"'{v.Name}' ({v.Id.Value()})"))}{(partial.Count > 8 ? ", …" : "")}",
                            "Use a more specific name, the element id, or target.onSheet to disambiguate."
                        )
                    ]
                );
            }

            match = partial.FirstOrDefault();
        }

        return match;
    }

    private static ViewSheet? FindSheet(DbDocument document, string sheetKey) =>
        new FilteredElementCollector(document).OfClass(typeof(ViewSheet)).Cast<ViewSheet>()
            .FirstOrDefault(s => string.Equals(s.SheetNumber, sheetKey, StringComparison.OrdinalIgnoreCase)
                                 || string.Equals(s.Name, sheetKey, StringComparison.OrdinalIgnoreCase));

    private static (ViewSheet Sheet, ScheduleSheetInstance Instance) ResolveScheduleplacement(
        DbDocument document,
        ViewSchedule schedule,
        string? onSheet
    ) {
        var instances = new FilteredElementCollector(document).OfClass(typeof(ScheduleSheetInstance))
            .Cast<ScheduleSheetInstance>()
            .Where(i => i.ScheduleId == schedule.Id && document.GetElement(i.OwnerViewId) is ViewSheet)
            .ToList();
        if (!string.IsNullOrWhiteSpace(onSheet)) {
            var sheet = FindSheet(document, onSheet!);
            instances = instances.Where(i => i.OwnerViewId == sheet?.Id).ToList();
        }

        var instance = instances.FirstOrDefault() ?? throw BridgeOperationExceptions.Conflict(
            $"Schedule '{schedule.Name}' is not placed on a sheet{(onSheet is null ? "" : $" matching '{onSheet}'")}.",
            [
                BridgeOperationExceptions.Issue(
                    "$.target",
                    "ScheduleNotSheeted",
                    "Schedules can only be captured as placed on a sheet (what the user actually sees).",
                    "Read the schedule contents with revit.query.schedule instead, or place it on a sheet first."
                )
            ]
        );
        return ((ViewSheet)document.GetElement(instance.OwnerViewId), instance);
    }

    private static BoundingBoxXYZ? ResolveFocusBox(DbDocument document, View view, RevitViewImageFocus? focus) {
        if (focus is null) return null;
        if (view is ViewSheet) {
            throw BridgeOperationExceptions.Conflict(
                "Focus is not supported on sheets.",
                [
                    BridgeOperationExceptions.Issue("$.focus", "FocusOnSheet",
                        "Sheets have no model crop box.", "Capture the placed view instead, with the same focus.")
                ]
            );
        }

        List<ElementId> ids;
        if (focus.ElementIds is { Count: > 0 } explicitIds) {
            ids = explicitIds.Select(id => id.ToElementId()).ToList();
        } else if (focus.Selection) {
            ids = SelectionOf(RequireUi(document, "selection"))!;
            if (ids.Count == 0) throw FocusError("EmptySelection", "Nothing is selected in Revit.");
        } else if (!string.IsNullOrWhiteSpace(focus.ScopeBox)) {
            var scopeBox = new FilteredElementCollector(document)
                .OfCategory(BuiltInCategory.OST_VolumeOfInterest)
                .FirstOrDefault(e => string.Equals(e.Name, focus.ScopeBox, StringComparison.OrdinalIgnoreCase)
                                     || e.Id.Value().ToString(CultureInfo.InvariantCulture) == focus.ScopeBox)
                ?? throw FocusError("ScopeBoxNotFound", $"No scope box named '{focus.ScopeBox}'.");
            return scopeBox.get_BoundingBox(null);
        } else {
            throw FocusError("EmptyFocus", "Set exactly one of focus.elementIds, focus.selection, or focus.scopeBox.");
        }

        return document.UnionBoundingBox(ids, view)
               ?? throw FocusError("NoFocusGeometry", "None of the focus elements have a bounding box in this view.");
    }

    private static BridgeOperationException FocusError(string code, string detail) =>
        BridgeOperationExceptions.Conflict(
            "Cannot resolve focus.",
            [BridgeOperationExceptions.Issue("$.focus", code, detail, "Adjust the focus and retry, or omit focus for the whole view.")]
        );

    private static LoadedFamiliesFilter ValidateMatrixFilter(LoadedFamiliesMatrixRequest request) {
        var categoryNames = request.Filter?.CategoryNames
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .Select(name => name.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList() ?? [];
        if (categoryNames.Count == 0) {
            const string message = "Loaded families matrix requires at least one category filter.";
            throw BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue(
                "$.filter.categoryNames", "CategoryFilterRequired", message, "Provide one or more category names and retry.")]);
        }
        return (request.Filter ?? new LoadedFamiliesFilter()) with { CategoryNames = categoryNames };
    }

    private static UIDocument? ActiveUi(DbDocument document) =>
        RevitUiSession.CurrentUIApplication.GetActiveUIDocumentFor(document);

    private static UIDocument RequireUi(DbDocument document, string needs) =>
        ActiveUi(document) ?? throw (document.IsHeadless()
            ? BridgeOperationExceptions.Conflict(
                $"'{document.Title}' is open without a Revit window, so it has no {needs}. Open it in a Revit window and try again.",
                [BridgeOperationExceptions.Issue("$", "DocumentHeadless",
                    $"This request needs the {needs}, which only the active windowed document has; a headless document cannot be activated.",
                    "Name explicit element, view, or sheet ids in the request, or run `pea script execute` against this document.")])
            : BridgeOperationExceptions.Conflict(
                $"This request needs the {needs}, and '{document.Title}' is not the active document.",
                [BridgeOperationExceptions.Issue("$", "DocumentNotActive",
                    $"Only the active document has a {needs}.",
                    "Activate its window in Revit and retry, or name explicit element, view, or sheet ids in the request.")]));

    private static UIDocument? UiFor(DbDocument document, bool needsUi, string needs) =>
        needsUi ? RequireUi(document, needs) : ActiveUi(document);

    private static List<ElementId>? SelectionOf(UIDocument? ui) => ui?.Selection.GetElementIds().ToList();

    private static RevitDocumentSessionContextData CreateDocumentSessionContext() {
        var uiApp = RevitUiSession.CurrentUIApplication;
        var activeDocument = uiApp.GetActiveDocument();
        var summaries = uiApp.GetOpenDocuments()
            .Select(doc => CreateDocumentSummary(doc, activeDocument))
            .OrderByDescending(doc => doc.IsActive)
            .ThenBy(doc => doc.Title, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var active = summaries.FirstOrDefault(doc => doc.IsActive);
        return new(active is not null, active, summaries.Count, summaries);
    }

    private static RevitDocumentSummary CreateDocumentSummary(DbDocument document, DbDocument? activeDocument) {
        var key = document.DocumentKeyId();
        return new(key, document.Title, document.GetDocumentPath(), document.IsFamilyDocument, document.IsWorkshared,
            string.Equals(key, activeDocument?.DocumentKeyId(), StringComparison.OrdinalIgnoreCase),
            document.IsHeadless(), document.IsModifiable, document.IsReadOnly, document.IsModelInCloud,
            document.GetCloudProjectGuid(), document.GetCloudModelGuid(), document.GetCloudModelUrn());
    }
}
