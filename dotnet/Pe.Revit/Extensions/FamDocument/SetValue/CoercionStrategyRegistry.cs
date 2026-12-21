using Pe.Revit.Extensions.FamDocument.SetValue.CoercionStrategies;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Extensions.FamDocument.SetValue;

public static class ParamCoercionStrategyRegistry {
    private static readonly Dictionary<string, ICoercionStrategy> _instances = new();
    private static readonly object _lock = new();

    static ParamCoercionStrategyRegistry() {
        Register(MappingStrategy.Strict.ToString(), new Strict());
        Register(MappingStrategy.CoerceByStorageType.ToString(), new CoerceByStorageType());

        Register(MappingStrategy.CoerceMeasurableToNumber.ToString(), new CompositeStrategy(
            new CoerceMeasurableToNumber(),
            new CoerceByStorageType()
        ));

        Register(nameof(MappingStrategy.CoerceElectrical), new CoerceElectrical());
    }

    public static void Register(string name, ICoercionStrategy instance) {
        lock (_lock) _instances[name] = instance;
    }

    public static ICoercionStrategy Get(string name) {
        if (!_instances.TryGetValue(name, out var instance)) {
            throw new KeyNotFoundException(
                $"Coercion strategy '{name}' not found. Available strategies: {string.Join(", ", GetAllNames())}");
        }

        return instance;
    }

    public static IEnumerable<string> GetAllNames() => _instances.Keys;
}

public static class ValueCoercionStrategyRegistry {
    private static readonly Dictionary<string, ICoercionStrategy> _instances = new();
    private static readonly object _lock = new();

    static ValueCoercionStrategyRegistry() {
        Register(MappingStrategy.Strict.ToString(), new Strict());
        Register(MappingStrategy.CoerceByStorageType.ToString(), new CoerceByStorageType());

        Register(MappingStrategy.CoerceMeasurableToNumber.ToString(), new CompositeStrategy(
            new CoerceMeasurableToNumber(),
            new CoerceByStorageType()
        ));

        Register(nameof(MappingStrategy.CoerceElectrical), new CoerceElectrical());
    }

    public static void Register(string name, ICoercionStrategy instance) {
        lock (_lock) _instances[name] = instance;
    }

    public static ICoercionStrategy Get(string name) {
        if (!_instances.TryGetValue(name, out var instance)) {
            throw new KeyNotFoundException(
                $"Coercion strategy '{name}' not found. Available strategies: {string.Join(", ", GetAllNames())}");
        }

        return instance;
    }

    public static IEnumerable<string> GetAllNames() => _instances.Keys;
}
