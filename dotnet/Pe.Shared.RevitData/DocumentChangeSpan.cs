namespace Pe.Shared.RevitData;

/// <summary>Wire copy of the SDK <c>DocumentBasis(Key, Source, Fence, Revision)</c>. All four fields together are the
/// reuse key: SDK <c>PeDocumentIdentity.ChangesSince</c> matches the whole record.</summary>
public sealed record DocumentBasisRef(string Key, string Source, DocumentOpenFence Fence, long Revision);

/// <summary>The SDK edit interval one relevance answer covers: every change from <see cref="Before" /> through
/// <see cref="After" />. Families, Space, and Ducts cite the same span for the same edit.</summary>
public sealed record DocumentChangeSpan(DocumentBasisRef Before, DocumentBasisRef After);

/// <summary>Which domain evaluates relevance over an SDK change interval.</summary>
public enum DocumentChangeDomain {
    /// <summary>Strict whole-document check: any edit invalidates.</summary>
    Any,
    /// <summary>Ductwork, HVAC equipment/terminals, MEP systems, levels, phases, views, settings, and store.</summary>
    Ducts,
    /// <summary>Loaded family definitions and project-level family matrix inputs.</summary>
    Families
}

/// <summary>Domain-specific relevance verdict over a single SDK <see cref="DocumentChangeSpan" />.</summary>
public enum DocumentChangeVerdict {
    /// <summary>Complete interval with no changes affecting the requested domain.</summary>
    Unaffected,
    /// <summary>One or more resolved edits affect the requested domain; re-extract.</summary>
    Affected,
    /// <summary>Missing, incomplete, opaque, oversized, deleted, or unresolvable interval; force a fresh read.</summary>
    Unknown
}

public sealed record DocumentChangesRequest(
    DocumentBasisRef Since,
    DocumentChangeDomain? Domain = null
);

/// <summary>
///     Result of validating an SDK change interval. <see cref="Unchanged" /> is true only for a complete, empty
///     interval ending at the requested basis; <see cref="Verdict" /> carries domain-specific relevance when requested.
/// </summary>
public sealed record DocumentChangesData(
    bool Unchanged,
    DocumentChangeVerdict? Verdict = null,
    DocumentChangeSpan? Span = null,
    string? Reason = null
);

/// <summary>Portable mirror of SDK <c>DocumentChangeKind</c> for Revit-free interval policy evaluation.</summary>
public enum DocumentIntervalKind { Edit, Saved, SavedAs, Synchronized, Closed }

/// <summary>Portable mirror of one SDK <c>DocumentChange</c> step.</summary>
public sealed record DocumentIntervalStep(
    DocumentBasisRef Before,
    DocumentBasisRef After,
    DocumentIntervalKind Kind,
    IReadOnlyList<long> Added,
    IReadOnlyList<long> Modified,
    IReadOnlyList<long> Deleted,
    bool Complete
) {
    public bool IsOpaqueEdit =>
        !this.Complete
        || (this.Kind == DocumentIntervalKind.Edit
            && this.Added.Count == 0
            && this.Modified.Count == 0
            && this.Deleted.Count == 0);
}

/// <summary>Portable mirror of an SDK <c>DocumentInterval</c>.</summary>
public sealed record DocumentIntervalSnapshot(bool Complete, IReadOnlyList<DocumentIntervalStep> Steps);

/// <summary>Result of checking SDK interval opacity before domain classification.</summary>
public readonly record struct IntervalOpacityResult(bool IsOpaque, string? Reason) {
    public static readonly IntervalOpacityResult Clear = new(false, null);
    public static IntervalOpacityResult Opaque(string reason) => new(true, reason);
}

/// <summary>Element impact on ductwork/HVAC snapshot walks.</summary>
public enum DuctsElementImpact {
    /// <summary>Proven outside the ductwork domain (e.g. architectural wall or non-MEP generic model).</summary>
    Unaffected,
    /// <summary>Element or type may affect ductwork topology, flows, parameters, levels, phases, or store.</summary>
    Relevant,
    /// <summary>Element id could not be resolved; interval must be treated as unknown.</summary>
    Unresolved
}

/// <summary>
///     Portable, Revit-free single source of truth for SDK interval opacity and Ducts relevance classification.
///     Revit adapters in <c>Pe.Revit</c> convert live SDK intervals to <see cref="DocumentIntervalSnapshot" /> and
///     delegate here so portable .NET tests and live Revit prove the exact same rules.
/// </summary>
public static class DocumentIntervalEvaluator {
    /// <summary>Past this many changed ids in one interval, classifying costs more than reading again.</summary>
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
