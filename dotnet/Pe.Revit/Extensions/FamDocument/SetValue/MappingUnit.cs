using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Extensions.FamDocument.SetValue;

public static class MappingUnit {
    public static ForgeTypeId Resolve(ForgeTypeId spec, string symbol) {
        var leaf = MappingUnits.Leaf(spec.TypeId);
        if (MappingUnits.Refusal(leaf, symbol) is { } why) throw new ArgumentException(why);
        return (ForgeTypeId)typeof(UnitTypeId).GetProperty(MappingUnits.Find(leaf, symbol)!.RevitName)!.GetValue(null)!;
    }

    public static string Hint(FamilyParameter destination) =>
        MappingUnits.Hint(destination.Definition.Name, MappingUnits.Leaf(destination.Definition.GetDataType().TypeId));
}

public sealed class MissingUnitException(string message) : ArgumentException(message);
