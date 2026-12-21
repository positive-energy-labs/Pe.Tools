using Pe.Revit.Global;

namespace Pe.Revit.Extensions.FamDocument.SetValue.CoercionStrategies;

public class Strict : ICoercionStrategy {
    public bool CanMap(CoercionContext context) =>
        context.SourceStorageType == context.TargetStorageType;

    public Result<FamilyParameter> Map(CoercionContext context) {
        var fm = context.FamilyManager;
        var target = context.TargetParam;

        switch (context.SourceValue) {
        case double doubleValue:
            fm.Set(target, doubleValue);
            return target;
        case int intValue:
            fm.Set(target, intValue);
            return target;
        case string stringValue:
            fm.Set(target, stringValue);
            return target;
        case ElementId elementIdValue:
            fm.Set(target, elementIdValue);
            return target;
        case null:
            return new ArgumentException("Invalid null value for strict coercion");
        default:
            return new ArgumentException(
                $"Invalid type of value to set ({context.SourceValue?.GetType().Name ?? "null"})");
        }
    }
}
