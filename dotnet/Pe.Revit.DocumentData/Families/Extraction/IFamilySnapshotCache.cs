using Pe.Shared.RevitData.Families;

namespace Pe.Revit.DocumentData.Families.Extraction;

public interface IFamilySnapshotCache {
    bool TryGet(long familyId, out AuthoredFamilySnapshot record);

    void Store(AuthoredFamilySnapshot record);
}
