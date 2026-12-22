using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Extensions.FamManager;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.FamilyFoundry.Capture;

public class ParameterSnapshotCollector : IProjectSnapshotCollector, IFamilySnapshotCollector {
    bool IFamilySnapshotCollector.ShouldCollect(FamilySnapshot snapshot) =>
        snapshot.Parameters == null ||
        snapshot.Parameters.Data?.Count == 0 ||
        snapshot.Parameters.IsPartial;

    void IFamilySnapshotCollector.Collect(FamilySnapshot snapshot, FamilyDocument famDoc) {
        if (snapshot.Parameters?.Data is { Count: > 0 } data) {
            snapshot.Parameters.Data =
                [.. data.Where(s => famDoc.FamilyManager.FindParameter(s.Name) != null)];
            SupplementWithFormulas(snapshot, famDoc);
        } else
            snapshot.Parameters = this.CollectFromFamilyDoc(famDoc);
    }

    bool IProjectSnapshotCollector.ShouldCollect(FamilySnapshot snapshot) =>
        snapshot.Parameters?.Data?.Count == 0 || snapshot.Parameters == null;

    public void Collect(FamilySnapshot snapshot, Document projectDoc, Family family) =>
        snapshot.Parameters = CollectFromProject(projectDoc, family);

    private static void SupplementWithFormulas(FamilySnapshot snapshot, FamilyDocument famDoc) {
        if (snapshot.Parameters?.Data == null || snapshot.Parameters.Data.Count == 0)
            return;

        var fm = famDoc.FamilyManager;

        var familyParamLookup = fm.GetParameters()
            .ToDictionary(p => ParameterIdentityFactory.FromFamilyParameter(p).Key, StringComparer.Ordinal);

        var updatedData = new List<ParameterSnapshot>();

        foreach (var existingSnap in snapshot.Parameters.Data) {
            var key = existingSnap.Identity.Key;

            if (familyParamLookup.TryGetValue(key, out var matchingParam)
                && !string.IsNullOrWhiteSpace(matchingParam.Formula)) {
                updatedData.Add(existingSnap with { Formula = matchingParam.Formula });
            } else {
                updatedData.Add(existingSnap);
            }
        }

        snapshot.Parameters.Data = updatedData;
    }

    private static CapturedCollection<ParameterSnapshot> CollectFromProject(Document doc, Family family) {
        var record = FamilySnapshotExtractor.ExtractFromProjectFamily(doc, family);

        return new CapturedCollection<ParameterSnapshot> {
            Source = SnapshotSource.Project,
            IsPartial = record.IsPartial,
            Issues = record.Issues.ToList(),
            Data = ToSnapshots(record)
        };
    }

    private CapturedCollection<ParameterSnapshot> CollectFromFamilyDoc(FamilyDocument famDoc) {
        var record = FamilySnapshotExtractor.ExtractFromFamilyDocument(famDoc.Document);

        return new CapturedCollection<ParameterSnapshot> {
            Source = SnapshotSource.FamilyDoc,
            IsPartial = record.IsPartial,
            Issues = record.Issues.ToList(),
            Data = ToSnapshots(record)
        };
    }

    private static List<ParameterSnapshot> ToSnapshots(AuthoredFamilySnapshot record) => [
        .. record.AuthoredParameters
            .Where(parameter => !IsInternalHelperParameter(parameter.Definition.Identity.Name))
            .Select(ParameterSnapshot.FromCanonical)
    ];


    private static bool IsInternalHelperParameter(string? parameterName) =>
        !string.IsNullOrWhiteSpace(parameterName) &&
        parameterName.StartsWith("FF_Internal_", StringComparison.Ordinal);
}
