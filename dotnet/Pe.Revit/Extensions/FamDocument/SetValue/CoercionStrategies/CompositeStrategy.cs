using Pe.Revit.Global;

namespace Pe.Revit.Extensions.FamDocument.SetValue.CoercionStrategies;

public class CompositeStrategy : ICoercionStrategy {
    private readonly ICoercionStrategy[] _strategies;

    public CompositeStrategy(params ICoercionStrategy[] strategies) => this._strategies = strategies;

    public bool CanMap(CoercionContext context) =>
        this._strategies.Any(strategy => strategy.CanMap(context));

    public Result<FamilyParameter> Map(CoercionContext context) {
        foreach (var strategy in this._strategies) {
            if (strategy.CanMap(context))
                return strategy.Map(context);
        }

        throw new InvalidOperationException(
            "No strategy could handle the conversion, but CanMap returned true");
    }
}
