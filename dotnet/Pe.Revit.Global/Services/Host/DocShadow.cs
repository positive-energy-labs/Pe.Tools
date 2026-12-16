using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.DocumentData.ProjectBrowser;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using Serilog;
using System.Collections.Concurrent;
using RevitDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

/// <summary>One shadow per SDK opening. Save As moves its basis, never its owner.</summary>
internal sealed class DocShadow : IProjectBrowserIndexProvider, IFamilySnapshotCache {
    private const int MaxProjectBrowserEntries = 16;
    private const int OversizedDeltaThreshold = 512;
    private static readonly ConcurrentDictionary<(string, string), DocShadow> Shadows = new();
    private DocumentBasis? _basis;

    private readonly object _sync = new();
    private readonly Dictionary<long, FamilySnapshotRecord> _familySnapshots = new();
    private readonly Dictionary<ProjectBrowserShadowKey, ProjectBrowserShadowEntry> _projectBrowserIndexes = new();
    private ParameterEvidencePrimitiveSet? _parameterEvidencePrimitives;

    private static (string, string) Opening(OpenFence fence) => (fence.IncarnationId, fence.OpenId);

    public static DocShadow For(RevitDocument document) {
        var basis = PeDocumentIdentity.Observe(document);
        var shadow = Shadows.GetOrAdd(Opening(basis.Fence), _ => new DocShadow());
        if (shadow._basis != null && shadow._basis != basis) shadow.Clear("missed observation");
        shadow._basis = basis;
        return shadow;
    }

    public static void HandleChange(TrackedDocument tracked, DocumentChange change, bool sandbox) {
        if (change.Kind == DocumentChangeKind.Closed) {
            Evict(change.Before.Fence);
            return;
        }
        if (!Shadows.TryGetValue(Opening(change.After.Fence), out var shadow)) return;
        if (change.Complete && shadow._basis == change.After) return;
        if (!change.Complete || shadow._basis != change.Before) shadow.Clear("incomplete observation");
        else if (!sandbox && change.Kind == DocumentChangeKind.Edit)
            shadow.Apply(change, id => ClassifyElement(tracked.Resolve(), id));
        shadow._basis = change.After;
    }

    public static void Evict(OpenFence fence) {
        if (Shadows.TryRemove(Opening(fence), out var shadow)) shadow.Clear("opening retired");
    }

    // ==================== IFamilySnapshotCache ====================

    public bool TryGet(long familyId, out FamilySnapshotRecord record) {
        lock (this._sync) {
#pragma warning disable CS8601 // TryGetValue's false path leaves record default; callers gate on the bool.
            return this._familySnapshots.TryGetValue(familyId, out record);
#pragma warning restore CS8601
        }
    }

    public void Store(FamilySnapshotRecord record) {
        if (record.IsPartial)
            return;

        lock (this._sync)
            this._familySnapshots[record.FamilyId] = record;
    }

    /// <summary>Point-in-time copy of the cached family snapshots (for save-boundary persistence).</summary>
    public IReadOnlyList<FamilySnapshotRecord> SnapshotFamilies() {
        lock (this._sync)
            return this._familySnapshots.Values.ToList();
    }

    // ==================== IProjectBrowserIndexProvider ====================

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

    // ==================== Parameter evidence primitives ====================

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

    // ==================== Eviction ====================

    internal void Apply(DocumentChange delta, Func<long, DeltaImpact> classify) {
        var totalIds = delta.Added.Count + delta.Modified.Count + delta.Deleted.Count;
        if (!delta.Complete || totalIds == 0) {
            // A group rollback can restore geometry without naming a single affected element.
            if (!delta.Complete || delta.Kind == DocumentChangeKind.Edit) this.Clear("unknown edit impact");
            return;
        }

        if (totalIds > OversizedDeltaThreshold) {
            this.Clear($"oversized delta ({totalIds} ids)");
            return;
        }

        var familyEvictions = new HashSet<long>();
        var browserDirty = false;
        var evidenceDirty = false;

        foreach (var id in delta.Added.Concat(delta.Modified)) {
            var impact = classify(id);
            if (impact.EvictFamilyId is { } familyId)
                _ = familyEvictions.Add(familyId);
            browserDirty |= impact.AffectsBrowserStructure;
            evidenceDirty |= impact.AffectsParameterEvidence;
        }

        // Deleted ids no longer resolve. A deleted element that WAS a cached family matches by id;
        // everything else about a deletion is unknowable, so browser/evidence evict conservatively.
        if (delta.Deleted.Count > 0) {
            browserDirty = true;
            evidenceDirty = true;
        }

        lock (this._sync) {
            foreach (var deletedId in delta.Deleted) {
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
                string.Join("|", delta.Transactions)
            );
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
                browserCount
            );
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

    private static DeltaImpact ClassifyElement(RevitDocument document, long id) {
        var element = ScheduleFreeGet(document, id);
        return element switch {
            Family family => new DeltaImpact(family.Id.Value(), false, false),
            FamilySymbol symbol => new DeltaImpact(symbol.Family?.Id.Value(), false, false),
            ViewSchedule => new DeltaImpact(null, true, true), // schedule fields feed evidence; schedules list feeds browser
            View or Level => new DeltaImpact(null, true, false),
            ParameterElement => new DeltaImpact(null, false, true),
            null => new DeltaImpact(null, true, true), // unresolvable: conservative
            _ => DeltaImpact.None
        };
    }

    private static Element? ScheduleFreeGet(RevitDocument document, long id) {
        try {
            return document.GetElement(id.ToElementId());
        } catch {
            return null;
        }
    }
}

/// <summary>What one changed element implies for the shadow's sections.</summary>
internal readonly record struct DeltaImpact(
    long? EvictFamilyId,
    bool AffectsBrowserStructure,
    bool AffectsParameterEvidence
) {
    public static readonly DeltaImpact None = new(null, false, false);
}

internal sealed record ProjectBrowserShadowKey(string Sections, int MaxSamples, ProjectBrowserResultView View) {
    public static ProjectBrowserShadowKey Create(
        IReadOnlyCollection<ProjectBrowserSection> sections,
        int maxSamples,
        ProjectBrowserResultView view
    ) => new(
        string.Join(",", sections.OrderBy(section => section.ToString()).Select(section => section.ToString())),
        maxSamples,
        view
    );
}

internal sealed record ProjectBrowserShadowEntry(
    ProjectBrowserCollectedIndex Index,
    List<RevitDataIssue> Issues,
    DateTimeOffset CreatedAt
);
