using Pe.Revit.SettingsRuntime.Modules.Schedules;
using Pe.Shared.StorageRuntime.Modules;

namespace Pe.Revit.SettingsRuntime.Modules;

public static class RevitSettingsRuntimeRegistration {
    public static IReadOnlyList<StructuralSettingsModuleDescriptor> StructuralModules { get; } = [
        .. ScheduleManagerSettingsRegistration.StructuralModules
    ];

    public static IReadOnlyList<ISettingsRootBinding> RootBindings { get; } = [
        .. ScheduleManagerSettingsRegistration.RootBindings
    ];
}
