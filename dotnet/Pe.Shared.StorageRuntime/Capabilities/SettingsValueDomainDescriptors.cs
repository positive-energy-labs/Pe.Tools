namespace Pe.Shared.StorageRuntime.Capabilities;

/// <summary>The options metadata shared by native providers and schema generation.</summary>
public static class SettingsValueDomainDescriptors {
    private static readonly IReadOnlyDictionary<string, SettingsValueDomainDescriptor> Domains =
        new SettingsValueDomainDescriptor[] {
            Suggestion(ValueDomainKeys.AnnotationTagFamilyNames, SettingsRuntimeMode.LiveDocument, Sibling(ValueDomainContextKeys.CategoryName)),
            Suggestion(ValueDomainKeys.AnnotationTagTypeNames, SettingsRuntimeMode.LiveDocument, Sibling(ValueDomainContextKeys.TagFamilyName)),
            Suggestion(ValueDomainKeys.CategoryNames, SettingsRuntimeMode.HostOnly),
            Suggestion(ValueDomainKeys.FamilyNames, SettingsRuntimeMode.LiveDocument),
            Suggestion(ValueDomainKeys.PropertyGroupNames, SettingsRuntimeMode.HostOnly),
            Suggestion(ValueDomainKeys.ScheduleFieldNames, SettingsRuntimeMode.LiveDocument, Sibling(ValueDomainContextKeys.CategoryName)),
            Suggestion(ValueDomainKeys.ScheduleViewTemplateNames, SettingsRuntimeMode.LiveDocument),
            Suggestion(ValueDomainKeys.SharedParameterNames, SettingsRuntimeMode.LiveDocument, Context(ValueDomainContextKeys.SelectedFamilyNames)),
            Suggestion(ValueDomainKeys.SpecNames, SettingsRuntimeMode.HostOnly),
            Constraint(ValueDomainKeys.UnitTypeIds, SettingsRuntimeMode.HostOnly),
            Constraint(ValueDomainKeys.SymbolTypeIds, SettingsRuntimeMode.HostOnly, Sibling(ValueDomainContextKeys.UnitTypeId)),
            Suggestion(ValueDomainKeys.LineStyleNames, SettingsRuntimeMode.LiveDocument),
            Constraint(ValueDomainKeys.CategoryIds, SettingsRuntimeMode.LiveDocument),
            Constraint(ValueDomainKeys.ElementUniqueIds, SettingsRuntimeMode.LiveDocument, Context(ValueDomainContextKeys.CategoryId)),
            Constraint(ValueDomainKeys.ParameterIdentities, SettingsRuntimeMode.LiveDocument,
                Context(ValueDomainContextKeys.CategoryId), Context(ValueDomainContextKeys.ElementUniqueIds),
                Context(ValueDomainContextKeys.ParameterScope), Context(ValueDomainContextKeys.WritableOnly),
                Context(ValueDomainContextKeys.StorageType), Context(ValueDomainContextKeys.DataTypeId))
        }.ToDictionary(descriptor => descriptor.Key, StringComparer.OrdinalIgnoreCase);

    public static IEnumerable<string> Keys => Domains.Keys;

    public static SettingsValueDomainDescriptor Get(string key) =>
        Domains.TryGetValue(key, out var descriptor)
            ? descriptor
            : throw new InvalidOperationException($"Unknown value domain '{key}'.");

    private static SettingsValueDomainDescriptor Suggestion(
        string key, SettingsRuntimeMode runtime, params SettingsOptionsDependency[] dependencies
    ) => new(key, SettingsOptionsMode.Suggestion, true, Array.AsReadOnly(dependencies), runtime);

    private static SettingsValueDomainDescriptor Constraint(
        string key, SettingsRuntimeMode runtime, params SettingsOptionsDependency[] dependencies
    ) => new(key, SettingsOptionsMode.Constraint, false, Array.AsReadOnly(dependencies), runtime);

    private static SettingsOptionsDependency Sibling(string key) => new(key, SettingsOptionsDependencyScope.Sibling);

    private static SettingsOptionsDependency Context(string key) => new(key, SettingsOptionsDependencyScope.Context);
}
