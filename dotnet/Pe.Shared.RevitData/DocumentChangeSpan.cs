using System.ComponentModel;
namespace Pe.Shared.RevitData;

public sealed record DocumentLinkedSourceRef(
    long LinkTypeId,
    string LinkName,
    string? TargetPath = null,
    string? CentralModelPath = null,
    string? Status = null,
    bool IsLoaded = false,
    bool VersionKnown = false,
    string? DocumentVersionGuid = null,
    int? NumberOfSaves = null,
    IReadOnlyList<double>? Transform = null
) {
    public bool Equals(DocumentLinkedSourceRef? other) {
        if (ReferenceEquals(this, other)) return true;
        if (other is null) return false;
        return this.LinkTypeId == other.LinkTypeId
            && string.Equals(this.LinkName, other.LinkName, StringComparison.Ordinal)
            && string.Equals(this.TargetPath, other.TargetPath, StringComparison.Ordinal)
            && string.Equals(this.CentralModelPath, other.CentralModelPath, StringComparison.Ordinal)
            && string.Equals(this.Status, other.Status, StringComparison.Ordinal)
            && this.IsLoaded == other.IsLoaded
            && this.VersionKnown == other.VersionKnown
            && string.Equals(this.DocumentVersionGuid, other.DocumentVersionGuid, StringComparison.Ordinal)
            && this.NumberOfSaves == other.NumberOfSaves
            && (this.Transform is null ? other.Transform is null : other.Transform is not null && this.Transform.SequenceEqual(other.Transform));
    }

    public override int GetHashCode() {
        unchecked {
            var hash = 17;
            hash = hash * 31 + this.LinkTypeId.GetHashCode();
            hash = hash * 31 + (this.LinkName is null ? 0 : StringComparer.Ordinal.GetHashCode(this.LinkName));
            hash = hash * 31 + (this.TargetPath is null ? 0 : StringComparer.Ordinal.GetHashCode(this.TargetPath));
            hash = hash * 31 + (this.CentralModelPath is null ? 0 : StringComparer.Ordinal.GetHashCode(this.CentralModelPath));
            hash = hash * 31 + (this.Status is null ? 0 : StringComparer.Ordinal.GetHashCode(this.Status));
            hash = hash * 31 + this.IsLoaded.GetHashCode();
            hash = hash * 31 + this.VersionKnown.GetHashCode();
            hash = hash * 31 + (this.DocumentVersionGuid is null ? 0 : StringComparer.Ordinal.GetHashCode(this.DocumentVersionGuid));
            hash = hash * 31 + (this.NumberOfSaves?.GetHashCode() ?? 0);
            if (this.Transform is not null) {
                foreach (var v in this.Transform) hash = hash * 31 + v.GetHashCode();
            }
            return hash;
        }
    }
}

[Description(
    "Wire copy of the SDK DocumentBasis(Key, Source, Fence, Revision) plus lossless saved-version and linked-source observations.")]
public sealed record DocumentBasisRef(string Key, string Source, DocumentOpenFence Fence, long Revision) {
    public long? SavedRevision { get; init; }
    public string? DocumentVersionGuid { get; init; }
    public int? NumberOfSaves { get; init; }
    public string? Fingerprint { get; init; }
    public IReadOnlyList<DocumentLinkedSourceRef>? LinkedSources { get; init; }

    public bool Equals(DocumentBasisRef? other) {
        if (ReferenceEquals(this, other)) return true;
        if (other is null) return false;
        return string.Equals(this.Key, other.Key, StringComparison.Ordinal)
            && string.Equals(this.Source, other.Source, StringComparison.Ordinal)
            && Equals(this.Fence, other.Fence)
            && this.Revision == other.Revision
            && this.SavedRevision == other.SavedRevision
            && string.Equals(this.DocumentVersionGuid, other.DocumentVersionGuid, StringComparison.Ordinal)
            && this.NumberOfSaves == other.NumberOfSaves
            && string.Equals(this.Fingerprint, other.Fingerprint, StringComparison.Ordinal)
            && (this.LinkedSources is null
                ? other.LinkedSources is null
                : other.LinkedSources is not null && this.LinkedSources.SequenceEqual(other.LinkedSources));
    }

    public override int GetHashCode() {
        unchecked {
            var hash = 17;
            hash = hash * 31 + (this.Key is null ? 0 : StringComparer.Ordinal.GetHashCode(this.Key));
            hash = hash * 31 + (this.Source is null ? 0 : StringComparer.Ordinal.GetHashCode(this.Source));
            hash = hash * 31 + (this.Fence?.GetHashCode() ?? 0);
            hash = hash * 31 + this.Revision.GetHashCode();
            hash = hash * 31 + (this.SavedRevision?.GetHashCode() ?? 0);
            hash = hash * 31 + (this.DocumentVersionGuid is null ? 0 : StringComparer.Ordinal.GetHashCode(this.DocumentVersionGuid));
            hash = hash * 31 + (this.NumberOfSaves?.GetHashCode() ?? 0);
            hash = hash * 31 + (this.Fingerprint is null ? 0 : StringComparer.Ordinal.GetHashCode(this.Fingerprint));
            if (this.LinkedSources is not null) {
                foreach (var item in this.LinkedSources) hash = hash * 31 + (item?.GetHashCode() ?? 0);
            }
            return hash;
        }
    }
}

[Description(
    "The SDK edit interval one relevance answer covers: every change from Before through\n" +
    "            After. Families, Space, and Ducts cite the same span for the same edit.")]
public sealed record DocumentChangeSpan(DocumentBasisRef Before, DocumentBasisRef After);

[Description("Which domain evaluates relevance over an SDK change interval.")]
public enum DocumentChangeDomain {
    Any,
    Ducts,
    Families
}

[Description("Domain-specific relevance verdict over a single SDK DocumentChangeSpan.")]
public enum DocumentChangeVerdict {
    Unaffected,
    Affected,
    Unknown
}

public sealed record DocumentChangesRequest(
    DocumentBasisRef Since,
    DocumentChangeDomain? Domain = null
);

[Description(
    "Result of validating an SDK change interval. Unchanged is true only for a complete, empty\n" +
    "interval ending at the requested basis; Verdict carries domain-specific relevance when requested.\n            ")]
public sealed record DocumentChangesData(
    bool Unchanged,
    DocumentChangeVerdict? Verdict = null,
    DocumentChangeSpan? Span = null,
    string? Reason = null
);

public enum DocumentIntervalKind { Edit, Saved, SavedAs, Synchronized, Closed }

public sealed record DocumentIntervalStep(
    DocumentBasisRef Before,
    DocumentBasisRef After,
    DocumentIntervalKind Kind,
    IReadOnlyList<long> Added,
    IReadOnlyList<long> Modified,
    IReadOnlyList<long> Deleted,
    bool Complete
) {
    public IReadOnlyList<string?> DeletedUniqueIds { get; init; } = [];

    public bool IsOpaqueEdit =>
        !this.Complete
        || (this.Kind == DocumentIntervalKind.Edit
            && this.Added.Count == 0
            && this.Modified.Count == 0
            && this.Deleted.Count == 0);
}

public sealed record DocumentIntervalSnapshot(bool Complete, IReadOnlyList<DocumentIntervalStep> Steps);

public readonly record struct IntervalOpacityResult(bool IsOpaque, string? Reason) {
    public static readonly IntervalOpacityResult Clear = new(false, null);
    public static IntervalOpacityResult Opaque(string reason) => new(true, reason);
}

public enum DuctsElementImpact {
    Unaffected,
    Relevant,
    Unresolved
}

public static class DocumentIntervalEvaluator {
    public const int OversizedChangeThreshold = 512;

    public static IntervalOpacityResult CheckOpacity(
        DocumentIntervalSnapshot interval,
        DocumentBasisRef since,
        DocumentBasisRef after
    ) {
        if (!interval.Complete)
            return IntervalOpacityResult.Opaque("The edit history since the prior reading is incomplete.");
        if (interval.Steps.Count == 0)
            return since == after
                ? IntervalOpacityResult.Clear
                : IntervalOpacityResult.Opaque("The edit history does not reach the current revision.");
        if (interval.Steps[^1].After != after)
            return IntervalOpacityResult.Opaque("An edit landed after the edit history was read.");
        foreach (var step in interval.Steps) {
            if (step.Kind == DocumentIntervalKind.Saved) continue;
            if (step.Kind != DocumentIntervalKind.Edit)
                return IntervalOpacityResult.Opaque($"The document was {step.Kind}.");
            if (step.IsOpaqueEdit)
                return IntervalOpacityResult.Opaque("An edit named no elements or was incomplete.");
        }
        return IntervalOpacityResult.Clear;
    }

    public static DocumentChangesData EvaluateAny(
        DocumentIntervalSnapshot interval,
        DocumentBasisRef since,
        DocumentBasisRef after
    ) {
        var span = new DocumentChangeSpan(since, after);
        var opacity = CheckOpacity(interval, since, after);
        if (opacity.IsOpaque)
            return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, opacity.Reason);
        if (interval.Steps.Count == 0)
            return new DocumentChangesData(true, DocumentChangeVerdict.Unaffected, span);
        var hasEdits = interval.Steps.Any(step => step.Kind == DocumentIntervalKind.Edit);
        return hasEdits
            ? new DocumentChangesData(false, DocumentChangeVerdict.Affected, span, "The document changed.")
            : new DocumentChangesData(false, DocumentChangeVerdict.Unaffected, span, "The document was saved without edits.");
    }

    public static DocumentChangesData EvaluateDucts(
        DocumentIntervalSnapshot interval,
        DocumentBasisRef since,
        DocumentBasisRef after,
        Func<long, DuctsElementImpact> classify
    ) {
        var span = new DocumentChangeSpan(since, after);
        var opacity = CheckOpacity(interval, since, after);
        if (opacity.IsOpaque)
            return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, opacity.Reason);
        if (interval.Steps.Count == 0)
            return new DocumentChangesData(true, DocumentChangeVerdict.Unaffected, span);

        var ids = 0;
        foreach (var step in interval.Steps) {
            if (step.Kind != DocumentIntervalKind.Edit) continue;
            ids += step.Added.Count + step.Modified.Count + step.Deleted.Count;
            if (ids > OversizedChangeThreshold)
                return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, $"Too many elements changed ({ids}).");
            if (step.Deleted.Count > 0)
                return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, "Deleted elements cannot be classified without re-reading.");
            foreach (var id in step.Added.Concat(step.Modified)) {
                var impact = classify(id);
                if (impact == DuctsElementImpact.Unresolved)
                    return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, "A changed element could not be read.");
                if (impact == DuctsElementImpact.Relevant)
                    return new DocumentChangesData(false, DocumentChangeVerdict.Affected, span, "A ductwork or HVAC element changed.");
            }
        }

        return new DocumentChangesData(false, DocumentChangeVerdict.Unaffected, span);
    }
}
