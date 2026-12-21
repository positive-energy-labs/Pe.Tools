using System.Reflection;

namespace Pe.Revit.DocumentData.Parameters;

public static class RevitParameterStorageTypeResolver {
    private static Dictionary<ForgeTypeId, StorageType>? _nonMeasurableCache;
    private static readonly object _lock = new();

    public static StorageType GetStorageType(ForgeTypeId specTypeId) {
        if (specTypeId == null || specTypeId.Empty())
            return StorageType.None;

        if (UnitUtils.IsMeasurableSpec(specTypeId))
            return StorageType.Double;

        if (Category.IsBuiltInCategory(specTypeId))
            return StorageType.ElementId;

        EnsureCacheBuilt();
        return _nonMeasurableCache!.TryGetValue(specTypeId, out var storageType)
            ? storageType
            : StorageType.None;
    }

    private static void EnsureCacheBuilt() {
        if (_nonMeasurableCache != null) return;

        lock (_lock) {
            if (_nonMeasurableCache != null) return;
            _nonMeasurableCache = BuildNonMeasurableCache();
        }
    }

    private static Dictionary<ForgeTypeId, StorageType> BuildNonMeasurableCache() {
        var cache = new Dictionary<ForgeTypeId, StorageType>();

        var nestedClassMappings = new (Type NestedClass, StorageType StorageType)[] {
            (typeof(SpecTypeId.String), StorageType.String), (typeof(SpecTypeId.Int), StorageType.Integer),
            (typeof(SpecTypeId.Boolean), StorageType.Integer),
            (typeof(SpecTypeId.Reference), StorageType.ElementId)
        };

        foreach (var (nestedClass, storageType) in nestedClassMappings) {
            var properties = nestedClass.GetProperties(BindingFlags.Public | BindingFlags.Static);

            foreach (var prop in properties) {
                if (prop.PropertyType != typeof(ForgeTypeId)) continue;

                var forgeTypeId = prop.GetValue(null) as ForgeTypeId;
                if (forgeTypeId != null && !forgeTypeId.Empty()) cache[forgeTypeId] = storageType;
            }
        }

        return cache;
    }
}
