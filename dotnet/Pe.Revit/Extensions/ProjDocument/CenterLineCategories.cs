using Autodesk.Revit.DB;

namespace Pe.Revit.Extensions.ProjDocument;

public static class CenterLineCategories {
    public static readonly IReadOnlyCollection<BuiltInCategory> All = Enum.GetValues(typeof(BuiltInCategory)).Cast<BuiltInCategory>()
        .Where(c => c.ToString().EndsWith("CenterLine", StringComparison.Ordinal)).ToHashSet();
}
