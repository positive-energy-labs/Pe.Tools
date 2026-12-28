using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.DocumentData.ProjectBrowser;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Operations;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using Serilog;
using System.Collections.Concurrent;
using System.Globalization;
using RevitDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

internal sealed class DocShadow : IProjectBrowserIndexProvider, IFamilySnapshotCache {
    private const int MaxProjectBrowserEntries = 16;
    private static readonly ConcurrentDictionary<(string, long), DocShadow> Shadows = new();
    private DocumentBasis? _basis;

    private readonly object _sync = new();
    private readonly Dictionary<long, AuthoredFamilySnapshot> _familySnapshots = new();
    private readonly Dictionary<ProjectBrowserShadowKey, ProjectBrowserShadowEntry> _projectBrowserIndexes = new();
    private ParameterEvidencePrimitiveSet? _parameterEvidencePrimitives;

    private static (string, long) Opening(OpenFence fence) => (fence.OpenIncarnationId, fence.OpenSequence);

    public static DocShadow For(RevitDocument document) {
        var basis = document.CaptureBasis();
        var openId = basis.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
        if (OperationMonitor.PreviewOf(openId) != null) return new DocShadow { _basis = basis };
        var shadow = Shadows.GetOrAdd(Opening(basis.Fence), _ => new DocShadow());
        if (shadow._basis != null && shadow._basis != basis) shadow.Clear("missed observation");
        shadow._basis = basis;
        return shadow;
    }

    public static void HandleChange(DocumentChange change, bool sandbox) {
        var fence = change.Document.Fence;
        if (!Shadows.TryGetValue(Opening(fence), out var shadow)) return;
        var after = change.Document.Basis;
        if (change.Synchronized || change.SaveKind == DocumentSaveKind.SyncToCentral) {
            shadow.Clear("synchronized");
            shadow._basis = after;
            return;
        }
        if (!change.IsOpaque && after is not null && shadow._basis == after) return;
        var openId = fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
        var isEdit = change.SaveKind is null or DocumentSaveKind.None;
        var tracked = DocumentTrackerAccessor.Current?.TryGet(change.Document.Key.Id);
        if (isEdit && tracked is not null && OperationMonitor.PreviewOf(openId) is { } preview) {
            if (shadow._basis == after) return;
            if (shadow._basis is null || shadow._basis.Revision + 1 != change.Revision)
                shadow.Clear("missed observation");
            preview.OnPreviewFailure(tracked, shadow.InvalidatePreview);
        } else if (change.IsOpaque || shadow._basis is null || shadow._basis.Revision + 1 != change.Revision) {
            shadow.Clear("incomplete observation");
        } else if (!sandbox && isEdit && tracked is not null) {
            shadow.Apply(change, id => FamiliesRelevance.ClassifyElement(tracked.Document, id));
        }
        shadow._basis = after;
    }

    private void InvalidatePreview(TrackedDocument _) => this.Clear("unconfirmed preview rollback");

    public static void Evict(OpenFence fence) {
        if (Shadows.TryRemove(Opening(fence), out var shadow)) shadow.Clear("opening retired");
    }

    public static void EvictByKey(string documentKeyId) {
        foreach (var pair in Shadows) {
            if (string.Equals(pair.Value._basis?.DocumentKeyId, documentKeyId, StringComparison.Ordinal)
                && Shadows.TryRemove(pair.Key, out var shadow)) {
                shadow.Clear("opening retired");
            }
        }
    }

    public bool TryGet(long familyId, out AuthoredFamilySnapshot record) {
        lock (this._sync) {
#pragma warning disable CS8601
            return this._familySnapshots.TryGetValue(familyId, out record);
#pragma warning restore CS8601
        }
    }

    public void Store(AuthoredFamilySnapshot record) {
        if (record.IsPartial)
            return;

        lock (this._sync)
            this._familySnapshots[record.FamilyId] = record;
    }

    public IReadOnlyList<AuthoredFamilySnapshot> SnapshotFamilies() {
        lock (this._sync)
            return this._familySnapshots.Values.ToList();
    }

    public ProjectBrowserCollectedIndex GetProjectBrowserIndex(
        RevitDocument document,
        IReadOnlyCollection<ProjectBrowserSection> sections,
        int maxSamples,
        ProjectBrowserResultView view,
        ProjectBrowserFilter? filter,
        List<RevitDataIssue> issues
    ) {
        if (filter != null)
            return ProjectBrowserCollector.CollectIndex(document, sections, maxSamples, view, filter, issues);

        var key = ProjectBrowserShadowKey.Create(sections, maxSamples, view);
        lock (this._sync) {
            if (this._projectBrowserIndexes.TryGetValue(key, out var entry)) {
                issues.AddRange(entry.Issues);
                return entry.Index;
            }
        }

        var collectedIssues = new List<RevitDataIssue>();
        var index = ProjectBrowserCollector.CollectIndex(document, sections, maxSamples, view, null, collectedIssues);
        issues.AddRange(collectedIssues);
        lock (this._sync) {
            this._projectBrowserIndexes[key] = new ProjectBrowserShadowEntry(index, collectedIssues, DateTimeOffset.UtcNow);
            while (this._projectBrowserIndexes.Count > MaxProjectBrowserEntries) {
                var oldest = this._projectBrowserIndexes.OrderBy(pair => pair.Value.CreatedAt).First();
                _ = this._projectBrowserIndexes.Remove(oldest.Key);
            }
        }

        return index;
    }

    public ParameterEvidencePrimitiveSet GetParameterEvidencePrimitives(RevitDocument document, bool useCache) {
        if (useCache) {
            lock (this._sync) {
                if (this._parameterEvidencePrimitives != null)
                    return this._parameterEvidencePrimitives with { CacheHit = true };
            }
        }

        var primitives = ParameterEvidenceCollector.CollectPrimitives(document);
        lock (this._sync)
            this._parameterEvidencePrimitives = primitives;

        return primitives;
    }

    internal void Apply(DocumentChange delta, Func<long, DeltaImpact> classify) {
        if (delta.IsOpaqueEdit()) {
            this.Clear("unknown edit impact");
            return;
        }

        var totalIds = delta.AddedElementIds.Count + delta.ModifiedElementIds.Count + delta.DeletedElementIds.Count;
        if (totalIds == 0) return;

        if (totalIds > FamiliesRelevance.OversizedChangeThreshold) {
            this.Clear($"oversized delta ({totalIds} ids)");
            return;
        }

        var familyEvictions = new HashSet<long>();
        var browserDirty = false;
        var evidenceDirty = false;

        foreach (var id in delta.AddedElementIds.Concat(delta.ModifiedElementIds)) {
            var impact = classify(id);
            if (impact.Unresolved) {
                this.Clear("unresolved element in edit");
                return;
            }
            if (impact.EvictFamilyId is { } familyId)
                _ = familyEvictions.Add(familyId);
            browserDirty |= impact.AffectsBrowserStructure;
            evidenceDirty |= impact.AffectsParameterEvidence;
        }

        if (delta.DeletedElementIds.Count > 0) {
            browserDirty = true;
            evidenceDirty = true;
        }

        lock (this._sync) {
            foreach (var deletedId in delta.DeletedElementIds) {
                if (this._familySnapshots.Remove(deletedId))
                    _ = familyEvictions.Add(deletedId);
            }

            foreach (var familyId in familyEvictions)
                _ = this._familySnapshots.Remove(familyId);

            if (browserDirty)
                this._projectBrowserIndexes.Clear();
            if (evidenceDirty)
                this._parameterEvidencePrimitives = null;
        }

        if (familyEvictions.Count > 0 || browserDirty || evidenceDirty) {
            Log.Debug(
                "DocShadow eviction: FamilyEvictions={FamilyEvictions}, BrowserCleared={BrowserCleared}, EvidenceCleared={EvidenceCleared}, DeltaIds={DeltaIds}, Transactions={Transactions}",
                familyEvictions.Count,
                browserDirty,
                evidenceDirty,
                totalIds,
                string.Join("|", delta.TransactionNames));
        }
    }

    internal void Clear(string reason) {
        lock (this._sync) {
            var familyCount = this._familySnapshots.Count;
            var browserCount = this._projectBrowserIndexes.Count;
            this._familySnapshots.Clear();
            this._projectBrowserIndexes.Clear();
            this._parameterEvidencePrimitives = null;
            Log.Debug(
                "DocShadow cleared: Reason={Reason}, RemovedFamilySnapshots={RemovedFamilySnapshots}, RemovedProjectBrowserIndexes={RemovedProjectBrowserIndexes}",
                reason,
                familyCount,
                browserCount);
        }
    }

    internal int CachedFamilyCount {
        get {
            lock (this._sync)
                return this._familySnapshots.Count;
        }
    }

    internal bool HasParameterEvidencePrimitives {
        get {
            lock (this._sync)
                return this._parameterEvidencePrimitives != null;
        }
    }

    internal int CachedProjectBrowserIndexCount {
        get {
            lock (this._sync)
                return this._projectBrowserIndexes.Count;
        }
    }
}

internal sealed record ProjectBrowserShadowKey(string Sections, int MaxSamples, ProjectBrowserResultView View) {
    public static ProjectBrowserShadowKey Create(
        IReadOnlyCollection<ProjectBrowserSection> sections,
        int maxSamples,
        ProjectBrowserResultView view
    ) => new(
        string.Join(",", sections.OrderBy(section => section.ToString()).Select(section => section.ToString())),
        maxSamples,
        view);
}

internal sealed record ProjectBrowserShadowEntry(
    ProjectBrowserCollectedIndex Index,
    List<RevitDataIssue> Issues,
    DateTimeOffset CreatedAt
);
