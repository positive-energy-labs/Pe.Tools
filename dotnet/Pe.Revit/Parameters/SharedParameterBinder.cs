namespace Pe.Revit.Parameters;

public sealed record SharedDefinitionSpec(
    string Name,
    ForgeTypeId DataType,
    string GroupName = "TempGroup",
    string Description = "",
    Guid? Guid = null,
    bool Visible = true,
    bool UserModifiable = true
);

public static class SharedParameterBinder {
    public static ExternalDefinition EnsureDefinition(TempSharedParamFile tempFile, SharedDefinitionSpec spec) {
        var group = tempFile.DefinitionFile.Groups.get_Item(spec.GroupName)
                    ?? tempFile.DefinitionFile.Groups.Create(spec.GroupName);
        return EnsureDefinition(group, spec);
    }

    public static ExternalDefinition EnsureDefinition(DefinitionGroup group, SharedDefinitionSpec spec) {
        if (string.IsNullOrWhiteSpace(spec.Name))
            throw new ArgumentException("Shared parameter name is required.", nameof(spec));

        if (group.Definitions.get_Item(spec.Name) is ExternalDefinition existing) {
            if (existing.GetDataType() != spec.DataType || spec.Guid is { } expectedGuid && existing.GUID != expectedGuid)
                throw new InvalidOperationException($"Shared definition '{spec.Name}' already exists with a different identity or datatype.");
            return existing;
        }

        var options = new ExternalDefinitionCreationOptions(spec.Name, spec.DataType) {
            Description = spec.Description,
            Visible = spec.Visible,
            UserModifiable = spec.UserModifiable
        };
        if (spec.Guid is { } guid && guid != System.Guid.Empty)
            options.GUID = guid;

        return (ExternalDefinition)group.Definitions.Create(options);
    }

    public static bool Bind(
        Document document,
        Definition definition,
        IEnumerable<BuiltInCategory> categories,
        bool isInstance = true,
        ForgeTypeId? groupTypeId = null
    ) {
        var categorySet = document.Application.Create.NewCategorySet();
        foreach (var builtInCategory in categories.Distinct())
            _ = categorySet.Insert(builtInCategory.ToCategory(document));

        ElementBinding binding = isInstance
            ? document.Application.Create.NewInstanceBinding(categorySet)
            : document.Application.Create.NewTypeBinding(categorySet);

        var bindings = document.ParameterBindings;
        return bindings.Contains(definition)
            ? bindings.ReInsert(definition, binding, groupTypeId ?? GroupTypeId.Data)
            : bindings.Insert(definition, binding, groupTypeId ?? GroupTypeId.Data);
    }

    public static SharedParameterElement EnsureProjectBinding(
        Document document,
        SharedDefinitionSpec spec,
        IEnumerable<BuiltInCategory> categories,
        bool isInstance = true,
        ForgeTypeId? groupTypeId = null
    ) {
        if (spec.Guid is not { } guid || guid == System.Guid.Empty)
            throw new ArgumentException("EnsureProjectBinding requires a stable shared parameter GUID.", nameof(spec));

        var existing = SharedParameterElement.Lookup(document, guid);
        if (existing != null && document.ParameterBindings.Contains(existing.GetDefinition()))
            return existing;

        using var tempFile = existing == null ? new TempSharedParamFile(document) : null;
        Definition definition = existing != null
            ? existing.GetDefinition()
            : EnsureDefinition(tempFile!, spec);

        if (!Bind(document, definition, categories, isInstance, groupTypeId))
            throw new InvalidOperationException($"Could not bind shared parameter '{spec.Name}'.");

        return SharedParameterElement.Lookup(document, guid)
               ?? throw new InvalidOperationException($"Shared parameter '{spec.Name}' bound but not resolvable.");
    }
}
