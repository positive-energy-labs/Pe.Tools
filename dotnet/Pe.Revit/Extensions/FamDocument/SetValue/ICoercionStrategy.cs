using Pe.Revit.Global;

namespace Pe.Revit.Extensions.FamDocument.SetValue;

public interface ICoercionStrategy {
    bool CanMap(CoercionContext context);

    Result<FamilyParameter> Map(CoercionContext context);
}
