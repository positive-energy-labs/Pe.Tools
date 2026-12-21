using Autodesk.Revit.DB;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

public static class DuctsRelevance {
    private static readonly HashSet<BuiltInCategory> NonMepFamilyCategories = [
        BuiltInCategory.OST_GenericModel,
        BuiltInCategory.OST_Furniture,
        BuiltInCategory.OST_FurnitureSystems,
        BuiltInCategory.OST_Doors,
        BuiltInCategory.OST_Windows,
        BuiltInCategory.OST_Casework,
        BuiltInCategory.OST_Planting,
        BuiltInCategory.OST_Entourage,
        BuiltInCategory.OST_Columns,
        BuiltInCategory.OST_StructuralColumns,
        BuiltInCategory.OST_StructuralFraming,
        BuiltInCategory.OST_Parking,
        BuiltInCategory.OST_Site
    ];

    public static DocumentChangesData Check(Document document, DocumentBasis since) {
        var interval = PeDocumentIdentity.ChangesSince(document, since);
        var after = PeDocumentIdentity.Observe(document);
        return DocumentIntervalEvaluator.EvaluateDucts(
            interval.ToPortable(),
            since.ToWire(),
            after.ToWire(),
            id => ClassifyElement(document, id));
    }

    public static DuctsElementImpact ClassifyElement(Document document, long id) {
        var element = SafeGetElement(document, id);
        return element switch {
            null => DuctsElementImpact.Unresolved,
            Wall or Floor or RoofBase or Ceiling or Grid or CurveElement or TextNote or Dimension
                or ReferencePlane or DirectShape or FilledRegion => DuctsElementImpact.Unaffected,
            FamilyInstance instance => IsNonMepCategory(instance.Category)
                ? DuctsElementImpact.Unaffected
                : DuctsElementImpact.Relevant,
            FamilySymbol symbol => IsNonMepCategory(symbol.Category)
                ? DuctsElementImpact.Unaffected
                : DuctsElementImpact.Relevant,
            Family family => IsNonMepCategory(family.FamilyCategory)
                ? DuctsElementImpact.Unaffected
                : DuctsElementImpact.Relevant,
            _ => DuctsElementImpact.Relevant
        };
    }

    private static bool IsNonMepCategory(Category? category) {
        if (category is null) return false;
        try {
            return NonMepFamilyCategories.Contains(category.BuiltInCategory);
        } catch {
            return false;
        }
    }

    private static Element? SafeGetElement(Document document, long id) {
        try {
            return document.GetElement(id.ToElementId());
        } catch {
            return null;
        }
    }
}
