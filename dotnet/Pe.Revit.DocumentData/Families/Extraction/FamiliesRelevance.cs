using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;

namespace Pe.Revit.DocumentData.Families.Extraction;

public readonly record struct DeltaImpact(
    long? EvictFamilyId,
    bool AffectsBrowserStructure,
    bool AffectsParameterEvidence,
    bool AffectsProjectValues = false,
    bool Unresolved = false
) {
    public static readonly DeltaImpact None = new(null, false, false);

    public static readonly DeltaImpact Unlisted = new(null, true, true, AffectsProjectValues: true);
}

public static class FamiliesRelevance {
    public const int OversizedChangeThreshold = 512;

    public static LoadedFamiliesRelevance Check(Document document, DocumentBasis since) {
        var interval = document.ChangesSince(since);
        var after = document.CaptureBasis();
        return Classify(interval, since, after, id => ClassifyElement(document, id));
    }

    public static LoadedFamiliesRelevance Classify(DocumentChangeInterval interval, DocumentBasis since, DocumentBasis after,
        Func<long, DeltaImpact> classify) {
        var span = new DocumentChangeSpan(since.ToWire(), after.ToWire());
        LoadedFamiliesRelevance Unknown(string reason) => new(FamiliesRelevanceVerdict.Unknown, [], span, reason);
        if (DocumentIntervalPolicy.CheckInterval(interval, since, after) is { IsOpaque: true, Reason: var opaque })
            return Unknown(opaque!);

        var authored = new SortedSet<long>();
        var counts = false;
        var ids = 0;
        if (interval.Verdict == DocumentChangeIntervalVerdict.HasDelta && interval.ToPortableKind() == DocumentIntervalKind.Edit) {
            var changeIds = interval.AddedElementIds.Count + interval.ModifiedElementIds.Count + interval.DeletedElementIds.Count;
            if ((ids += changeIds) > OversizedChangeThreshold)
                return Unknown($"Too many elements changed ({ids}).");
            foreach (var id in interval.AddedElementIds.Concat(interval.ModifiedElementIds)) {
                var impact = classify(id);
                if (impact.Unresolved) return Unknown("A changed element could not be read.");
                if (impact.EvictFamilyId is { } familyId) _ = authored.Add(familyId);
                counts |= impact.AffectsProjectValues;
            }

            counts |= interval.DeletedElementIds.Count > 0;
        }

        return authored.Count > 0 ? new LoadedFamiliesRelevance(FamiliesRelevanceVerdict.Authored, [.. authored], span)
            : counts ? new LoadedFamiliesRelevance(FamiliesRelevanceVerdict.Counts, [], span)
            : new LoadedFamiliesRelevance(FamiliesRelevanceVerdict.Unaffected, [], span);
    }

    public static DeltaImpact ClassifyElement(Document document, long id) =>
        ScheduleFreeGet(document, id) switch {
            Family family => new DeltaImpact(family.Id.Value(), false, false),
            FamilySymbol { Family: { } family } => new DeltaImpact(family.Id.Value(), false, false),
            FamilyInstance => new DeltaImpact(null, false, false, AffectsProjectValues: true),
            ViewSchedule => new DeltaImpact(null, true, true, AffectsProjectValues: true),
            View => new DeltaImpact(null, true, false),
            ParameterElement => new DeltaImpact(null, false, true, AffectsProjectValues: true),
            null or FamilySymbol => new DeltaImpact(null, true, true, Unresolved: true),
            Wall or Floor or RoofBase or Ceiling or Grid or CurveElement or TextNote or Dimension or ReferencePlane
                or DirectShape =>
                DeltaImpact.None,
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
