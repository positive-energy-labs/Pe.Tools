using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.DocumentData.Families.Extraction;

/// <summary>What one changed element implies for document-owned family data and the in-session shadow.</summary>
public readonly record struct DeltaImpact(
    long? EvictFamilyId,
    bool AffectsBrowserStructure,
    bool AffectsParameterEvidence,
    bool AffectsProjectValues = false,
    bool Unresolved = false
) {
    public static readonly DeltaImpact None = new(null, false, false);

    /// <summary>A kind the table does not name: assume it feeds matrix values, the browser and parameter evidence.</summary>
    public static readonly DeltaImpact Unlisted = new(null, true, true, AffectsProjectValues: true);
}

/// <summary>
///     The single owner of element classification for family data. The SDK edit history says what changed; this
///     decides what that means for a Families reading. The DocShadow evicts from the same table.
/// </summary>
public static class FamiliesRelevance {
    /// <summary>Past this many ids in one interval, classifying costs more than reading again.</summary>
    public const int OversizedChangeThreshold = 512;

    /// <summary>API thread only. The SDK history since <paramref name="since" />, stamped with the current basis.</summary>
    public static LoadedFamiliesRelevance Check(Document document, DocumentBasis since) {
        var interval = PeDocumentIdentity.ChangesSince(document, since);
        var after = PeDocumentIdentity.Observe(document);
        return Classify(interval, since, after, id => ClassifyElement(document, id));
    }

    /// <summary>The verdict over the union of every change in the interval. A gap is never unaffected.</summary>
    public static LoadedFamiliesRelevance Classify(DocumentInterval interval, DocumentBasis since, DocumentBasis after,
        Func<long, DeltaImpact> classify) {
        var span = new DocumentChangeSpan(since.ToWire(), after.ToWire());
        LoadedFamiliesRelevance Unknown(string reason) => new(FamiliesRelevanceVerdict.Unknown, [], span, reason);
        if (DocumentIntervalPolicy.CheckInterval(interval, since, after) is { IsOpaque: true, Reason: var opaque })
            return Unknown(opaque!);

        var authored = new SortedSet<long>();
        var counts = false;
        var ids = 0;
        foreach (var change in interval.Changes.Where(change => change.Kind == DocumentChangeKind.Edit)) {
            var changeIds = change.Added.Count + change.Modified.Count + change.Deleted.Count;
            if ((ids += changeIds) > OversizedChangeThreshold)
                return Unknown($"Too many elements changed ({ids}).");
            foreach (var id in change.Added.Concat(change.Modified)) {
                var impact = classify(id);
                if (impact.Unresolved) return Unknown("A changed element could not be read.");
                if (impact.EvictFamilyId is { } familyId) _ = authored.Add(familyId);
                counts |= impact.AffectsProjectValues;
            }

            // Deleted ids no longer resolve: an instance, type or family may be gone. Counts reads again from
            // Prepare, and the final Matrix re-extracts any shadow record whose family or types no longer match.
            counts |= change.Deleted.Count > 0;
        }

        return authored.Count > 0 ? new LoadedFamiliesRelevance(FamiliesRelevanceVerdict.Authored, [.. authored], span)
            : counts ? new LoadedFamiliesRelevance(FamiliesRelevanceVerdict.Counts, [], span)
            : new LoadedFamiliesRelevance(FamiliesRelevanceVerdict.Unaffected, [], span);
    }

    /// <summary>
    ///     Unaffected is earned, never the default: an element kind this table does not name is assumed to move
    ///     project values (units, referenced names, bindings), so the reading is taken again.
    /// </summary>
    public static DeltaImpact ClassifyElement(Document document, long id) =>
        ScheduleFreeGet(document, id) switch {
            Family family => new DeltaImpact(family.Id.Value(), false, false),
            FamilySymbol { Family: { } family } => new DeltaImpact(family.Id.Value(), false, false),
            // Placing, retyping or editing an instance changes counts and instance values, never an authored family.
            FamilyInstance => new DeltaImpact(null, false, false, AffectsProjectValues: true),
            // Schedule fields feed evidence and schedule membership; the schedules list feeds the browser.
            ViewSchedule => new DeltaImpact(null, true, true, AffectsProjectValues: true),
            View => new DeltaImpact(null, true, false),
            // Project parameter bindings decorate the matrix, not the authored record.
            ParameterElement => new DeltaImpact(null, false, true, AffectsProjectValues: true),
            null or FamilySymbol => new DeltaImpact(null, true, true, Unresolved: true), // unresolvable: conservative
            // Model and annotation geometry no family value, count or name reads. A host move that carries hosted
            // instances lists those instances too, and they classify as FamilyInstance above.
            Wall or Floor or RoofBase or Ceiling or Grid or CurveElement or TextNote or Dimension or ReferencePlane
                or DirectShape =>
                DeltaImpact.None,
            // Anything else (a Level, Material, ProjectInfo, units holder, binding or an unlisted kind) may be read
            // into a matrix value or name: refresh the reading and the shadow's browser and evidence.
            _ => DeltaImpact.Unlisted
        };

    private static Element? ScheduleFreeGet(Document document, long id) {
        try {
            return document.GetElement(id.ToElementId());
        } catch {
            return null;
        }
    }
}
