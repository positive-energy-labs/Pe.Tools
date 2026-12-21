using Pe.Revit.Extensions.FamDocument;

namespace Pe.Revit.FamilyFoundry.Capture;

public interface IFamilySnapshotCollector {
    bool ShouldCollect(FamilySnapshot snapshot);

    void Collect(FamilySnapshot snapshot, FamilyDocument famDoc);
}

public interface IProjectSnapshotCollector {
    bool ShouldCollect(FamilySnapshot snapshot);

    void Collect(FamilySnapshot snapshot, Document projectDoc, Family family);
}
