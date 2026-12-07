using Pe.Shared.StorageRuntime.Capabilities;

namespace Pe.Revit.SettingsRuntime.Json.ValueDomains;

public interface ISettingsValueDomainRegistry {
    void Register(string domainKey, Func<ISettingsValueDomain> factory);
    bool TryCreate(string domainKey, out ISettingsValueDomain domain);
    bool TryDescribe(string domainKey, out SettingsValueDomainDescriptor descriptor);
    void Clear();
}

public sealed class SettingsValueDomainRegistry : ISettingsValueDomainRegistry {
    private readonly Dictionary<string, Func<ISettingsValueDomain>> _factories =
        new(StringComparer.OrdinalIgnoreCase);

    public static SettingsValueDomainRegistry Shared { get; } = CreateDefaults();

    private static SettingsValueDomainRegistry CreateDefaults() {
        var registry = new SettingsValueDomainRegistry();
        foreach (var key in SettingsValueDomainDescriptors.Keys)
            registry.Register(key, DefaultFactory(key));
        return registry;
    }

    private static Func<ISettingsValueDomain> DefaultFactory(string key) => key switch {
        ValueDomainKeys.AnnotationTagFamilyNames => static () => new AnnotationTagFamilyNamesValueDomain(),
        ValueDomainKeys.AnnotationTagTypeNames => static () => new AnnotationTagTypeNamesValueDomain(),
        ValueDomainKeys.CategoryNames => static () => new CategoryNamesValueDomain(),
        ValueDomainKeys.FamilyNames => static () => new FamilyNamesValueDomain(),
        ValueDomainKeys.PropertyGroupNames => static () => new PropertyGroupNamesValueDomain(),
        ValueDomainKeys.ScheduleFieldNames => static () => new ScheduleFieldNamesValueDomain(),
        ValueDomainKeys.ScheduleViewTemplateNames => static () => new ScheduleViewTemplateNamesValueDomain(),
        ValueDomainKeys.SharedParameterNames => static () => new SharedParameterNamesValueDomain(),
        ValueDomainKeys.SpecNames => static () => new SpecNamesValueDomain(),
        ValueDomainKeys.UnitTypeIds => static () => new UnitTypeIdValueDomain(),
        ValueDomainKeys.SymbolTypeIds => static () => new SymbolTypeIdValueDomain(),
        ValueDomainKeys.LineStyleNames => static () => new LineStyleNamesValueDomain(),
        ValueDomainKeys.CategoryIds => static () => new CategoryIdsValueDomain(),
        ValueDomainKeys.ElementUniqueIds => static () => new ElementUniqueIdsValueDomain(),
        ValueDomainKeys.ParameterIdentities => static () => new ParameterIdentitiesValueDomain(),
        _ => throw new InvalidOperationException($"Value domain '{key}' has no native provider.")
    };

    public void Register(string domainKey, Func<ISettingsValueDomain> factory) {
        if (string.IsNullOrWhiteSpace(domainKey))
            throw new ArgumentException("Value domain key is required.", nameof(domainKey));
        if (factory == null)
            throw new ArgumentNullException(nameof(factory));

        this._factories[domainKey] = factory;
    }

    public bool TryCreate(string domainKey, out ISettingsValueDomain domain) {
        if (string.IsNullOrWhiteSpace(domainKey) || !this._factories.TryGetValue(domainKey, out var factory)) {
            domain = null!;
            return false;
        }

        domain = factory();
        return true;
    }

    public bool TryDescribe(string domainKey, out SettingsValueDomainDescriptor descriptor) {
        if (!this.TryCreate(domainKey, out var domain)) {
            descriptor = null!;
            return false;
        }

        descriptor = domain.Describe();
        return true;
    }

    public void Clear() => this._factories.Clear();
}
