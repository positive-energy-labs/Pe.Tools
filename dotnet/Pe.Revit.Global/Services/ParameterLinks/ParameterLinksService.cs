using Autodesk.Revit.DB.Electrical;
using Pe.Revit.DocumentData.ParameterLinks;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Failures;
using Pe.Revit.Operations;
using Pe.Revit.Parameters;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using Serilog;
using System.Collections.Concurrent;
using System.Globalization;
using RevitDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.ParameterLinks;

public sealed class ParameterLinksService {
    private readonly ParameterLinksProfileStorage _storage = new();
    private readonly ConcurrentDictionary<string, DocumentState> _states = new(StringComparer.Ordinal);
    private IUiDocumentTracker? _documents;
    private PeShellUpdaterForwarder? _shellUpdater;
    private ParameterLinksUpdater? _standaloneUpdater;
    private UpdaterId? _activeUpdaterId;

    public static ParameterLinksService Instance { get; } = new();

    private ParameterLinksService() { }

    public void Initialize(PeShellUpdaterForwarder shellUpdater, IUiDocumentTracker documents) {
        if (this._activeUpdaterId != null)
            return;

        this._documents = documents;
        this._shellUpdater = shellUpdater;
        this._activeUpdaterId = shellUpdater.GetUpdaterId();
        shellUpdater.Bind(this.ExecuteUpdater);
        documents.Opened += this.OnDocumentOpened;
        documents.Changed += this.OnDocumentChanged;
        documents.Closed += this.OnDocumentClosed;
        Log.Information("Parameter Links: service initialized on shell updater forwarder");
    }

    public void Initialize(AddInId addInId, IUiDocumentTracker documents) {
        if (this._activeUpdaterId != null)
            return;

        this._documents = documents;
        this._standaloneUpdater = new ParameterLinksUpdater(
            addInId,
            document => this._storage.Read(document).Profile);
        this._activeUpdaterId = this._standaloneUpdater.GetUpdaterId();
        UpdaterRegistry.RegisterUpdater(this._standaloneUpdater, true);
        documents.Opened += this.OnDocumentOpened;
        documents.Changed += this.OnDocumentChanged;
        documents.Closed += this.OnDocumentClosed;
        Log.Information("Parameter Links: service initialized");
    }

    public void Shutdown(bool clearShellUpdater = true) {
        if (this._documents != null) {
            this._documents.Opened -= this.OnDocumentOpened;
            this._documents.Changed -= this.OnDocumentChanged;
            this._documents.Closed -= this.OnDocumentClosed;
        }
        this._documents = null;

        if (this._shellUpdater != null) {
            if (clearShellUpdater)
                this._shellUpdater.Clear();
            this._shellUpdater = null;
        }

        if (this._standaloneUpdater != null) {
            try {
                if (UpdaterRegistry.IsUpdaterRegistered(this._standaloneUpdater.GetUpdaterId()))
                    UpdaterRegistry.UnregisterUpdater(this._standaloneUpdater.GetUpdaterId());
            } catch (Exception ex) {
                Log.Warning(ex, "Parameter Links: updater unregister failed");
            }
            this._standaloneUpdater = null;
        }

        this._activeUpdaterId = null;
        this._states.Clear();
    }

    private void ExecuteUpdater(UpdaterData data) {
        try {
            var document = data.GetDocument();
            var profile = this._storage.Read(document).Profile;
            if (profile == null)
                return;
            var (evaluation, applied) = ParameterLinksEngine.Reconcile(document, profile);
            if (applied > 0)
                Log.Information("Parameter Links: updater applied {Count} write(s) in '{Title}'", applied, document.Title);
            foreach (var issue in evaluation.Issues.Where(issue => issue.Severity == ParameterLinkIssueSeverity.Error))
                Log.Warning("Parameter Links: updater {Code}: {Message}", issue.Code, issue.Message);
        } catch (Exception ex) {
            Log.Error(ex, "Parameter Links: updater execution failed");
        }
    }

    public ParameterLinksData Detail(RevitDocument document, bool includeEvaluation = true) {
        var state = this.ResolveState(document);
        var evaluation = includeEvaluation && state.Profile != null
            ? ParameterLinksEngine.Evaluate(document, state.Profile)
            : null;
        if (state.ReadError != null)
            evaluation = AddStorageIssue(evaluation, state.ReadError);

        return new ParameterLinksData(
            state.Profile,
            evaluation,
            this.BuildStatus(state),
            false,
            0,
            state.Replacement);
    }

    public ParameterLinksData Apply(RevitDocument document, ParameterLinksApplyRequest request, bool preview) {
        var state = this.ResolveState(document, refreshTriggers: !preview);
        var profile = request.Profile ?? state.Profile;
        if (profile == null) {
            var missingProfileEvaluation = AddStorageIssue(
                null,
                state.ReadError ?? "No parameter-links profile is stored.");
            return new ParameterLinksData(null, missingProfileEvaluation, this.BuildStatus(state), false, 0);
        }

        var evaluated = ParameterLinksEngine.Evaluate(document, profile);
        var hasErrors = evaluated.Issues.Any(issue => issue.Severity == ParameterLinkIssueSeverity.Error);
        if (preview || hasErrors) {
            return new ParameterLinksData(profile, evaluated, this.BuildStatus(state, profile), false, 0,
                preview && !hasErrors && request.Profile != null ? state.Replacement : null);
        }

        var profileChanged = false;
        var applied = 0;
        ParameterLinkEvaluation evaluation = evaluated;
        var committed = false;
        using (var transaction = DocumentTx.Begin(document, "Pe Apply Parameter Links", DocumentTx.RejectErrors,
                   evaluated.Writes.Select(write => write.TargetElementId.ToElementId()).Append(document.ProjectInformation.Id).ToList())) {
            if (request.Profile != null)
                profileChanged = this._storage.Write(document, profile, request.Replacement);
            if (request.Reconcile)
                (evaluation, applied) = ParameterLinksEngine.Reconcile(document, profile);
            if ((profileChanged || applied > 0) &&
                !evaluation.Issues.Any(issue => issue.Severity == ParameterLinkIssueSeverity.Error)) {
                _ = transaction.CommitOrThrow();
                committed = true;
            }
        }

        if ((profileChanged || applied > 0) && !committed) {
            profileChanged = false;
            applied = 0;
        }

        var persisted = this._storage.Read(document);
        this.UpdateState(state, persisted);
        this.RegisterTriggers(document, persisted.Profile);

        return new ParameterLinksData(
            committed || request.Profile == null ? persisted.Profile : profile,
            evaluation,
            this.BuildStatus(state),
            profileChanged,
            applied);
    }

    private void OnDocumentOpened(TrackedDocumentSummary summary) {
        if (this._documents?.TryGet(summary.Key.Id) is { } tracked)
            this.RefreshDocument(tracked);
    }

    private void OnDocumentClosed(DocsCloseResult closed) =>
        _ = this._states.TryRemove(closed.DocumentKeyId, out _);

    private void RefreshDocument(TrackedDocument tracked) {
        try {
            var document = tracked.Document;
            if (!document.IsValidObject || document.IsFamilyDocument || document.IsLinked)
                return;
            var read = this._storage.Read(document);
            var state = this._states.GetOrAdd(tracked.Key.Id, _ => new DocumentState());
            this.UpdateState(state, read);
            this.RegisterTriggers(document, read.Profile);
        } catch (Exception ex) {
            Log.Error(ex, "Parameter Links: failed to initialize document state");
        }
    }

    private void OnDocumentChanged(DocumentChange change) {
        if (change.SaveKind is not (null or DocumentSaveKind.None) || change.Synchronized) return;
        var tracked = this._documents?.TryGet(change.Document.Key.Id);
        if (tracked is null) return;
        var openId = change.Document.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
        if (OperationMonitor.PreviewOf(openId) is { } preview) {
            preview.OnPreviewFailure(tracked, this.RefreshDocument);
            return;
        }
        if (change.IsOpaque || DocumentSandbox.IsInsideRollbackSandbox || DocumentSandbox.IsSandboxTransaction(change.TransactionNames)) return;
        try {
            var document = tracked.Document;
            if (!document.IsValidObject || document.IsFamilyDocument ||
                !change.ModifiedElementIds.Contains(document.ProjectInformation.Id.Value()))
                return;

            var read = this._storage.Read(document);
            this.UpdateState(this._states.GetOrAdd(tracked.Key.Id, _ => new DocumentState()), read);
            this.RegisterTriggers(document, read.Profile);
        } catch (Exception ex) {
            Log.Warning(ex, "Parameter Links: failed to refresh profile after a document change");
        }
    }

    private DocumentState ResolveState(RevitDocument document, bool refreshTriggers = true) {
        var tracked = refreshTriggers ? this._documents?.TryGet(document) : null;
        if (tracked != null
            && OperationMonitor.PreviewOf(tracked.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture)) == null) {
            var state = this._states.GetOrAdd(tracked.Key.Id, _ => new DocumentState());
            var read = this._storage.Read(document);
            this.UpdateState(state, read);
            this.RegisterTriggers(document, read.Profile);
            return state;
        }

        var direct = new DocumentState();
        this.UpdateState(direct, this._storage.Read(document));
        return direct;
    }

    private void RegisterTriggers(RevitDocument document, ParameterLinkProfile? profile) {
        if (this._activeUpdaterId is not { } updaterId
            || (document.TryGetOpenId(out var id) && OperationMonitor.PreviewOf(id) != null))
            return;

        try {
            UpdaterRegistry.RemoveDocumentTriggers(updaterId, document);
        } catch {
        }

        if (profile == null)
            return;

        if (ParameterLinksEngine.Validate(profile)
            .Any(issue => issue.Severity == ParameterLinkIssueSeverity.Error))
            return;

        var definitions = profile.Definitions.ToDictionary(definition => definition.Id, StringComparer.OrdinalIgnoreCase);
        var activeDefinitions = profile.Assignments
            .Where(assignment => assignment.Enabled)
            .Select(assignment => definitions.GetValueOrDefault(assignment.DefinitionId))
            .Where(definition => definition != null)
            .Cast<ParameterLinkDefinition>()
            .ToList();
        foreach (var sourceCategoryId in activeDefinitions
                     .Select(definition => definition.SourceCategoryId)
                     .Distinct()) {
            try {
                UpdaterRegistry.AddTrigger(
                    updaterId,
                    document,
                    new ElementCategoryFilter(((long)sourceCategoryId).ToElementId()),
                    Element.GetChangeTypeAny());
            } catch (Exception ex) {
                Log.Warning(ex, "Parameter Links: failed to register category {CategoryId}", sourceCategoryId);
            }
        }

        if (activeDefinitions.Any(definition =>
                definition.Relationship == ParameterLinkRelationship.ElectricalEquipmentCircuits)) {
            try {
                UpdaterRegistry.AddTrigger(
                    updaterId,
                    document,
                    new ElementClassFilter(typeof(ElectricalSystem)),
                    Element.GetChangeTypeAny());
            } catch (Exception ex) {
                Log.Warning(ex, "Parameter Links: failed to register electrical-circuit trigger");
            }
        }
    }

    private void UpdateState(DocumentState state, ProfileReadResult read) {
        state.Profile = read.Profile;
        state.HasStoredProfile = read.HasStoredProfile;
        state.ReadError = read.Error;
        state.Replacement = read.Replacement;
    }

    private ParameterLinksRuntimeStatus BuildStatus(DocumentState state, ParameterLinkProfile? overrideProfile = null) {
        var profile = overrideProfile ?? state.Profile;
        var enabledAssignments = profile?.Assignments.Count(assignment => assignment.Enabled) ?? 0;
        var enabledDefinitionIds = profile?.Assignments
            .Where(assignment => assignment.Enabled)
            .Select(assignment => assignment.DefinitionId)
            .ToHashSet(StringComparer.OrdinalIgnoreCase) ?? [];
        return new ParameterLinksRuntimeStatus(
            state.HasStoredProfile,
            this._activeUpdaterId != null,
            profile?.Definitions.Count(definition => enabledDefinitionIds.Contains(definition.Id)) ?? 0,
            enabledAssignments);
    }

    private static ParameterLinkEvaluation AddStorageIssue(ParameterLinkEvaluation? evaluation, string message) {
        evaluation ??= new ParameterLinkEvaluation();
        return evaluation with {
            Issues = [..evaluation.Issues, new ParameterLinkIssue {
                Code = "ProfileStorageInvalid",
                Severity = ParameterLinkIssueSeverity.Error,
                Message = message
            }]
        };
    }

    private sealed class DocumentState {
        public ParameterLinkProfile? Profile;
        public bool HasStoredProfile;
        public string? ReadError;
        public OwnerBlobReplacement? Replacement;
    }
}
