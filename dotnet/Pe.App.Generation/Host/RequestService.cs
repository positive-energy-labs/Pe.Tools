using Pe.Revit.Operations;
using Pe.Revit.SettingsRuntime.Json;
using Pe.Revit.SettingsRuntime.Json.ValueDomains;
using Pe.Revit.SettingsRuntime.Validation;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.SettingsStorage;
using Pe.Shared.StorageRuntime.Capabilities;
using Pe.Shared.StorageRuntime.Modules;

namespace Pe.Revit.Global.Services.Host;

internal sealed class RequestService(SettingsRuntimeRegistry modules) {
    internal FieldOptionsData GetFieldOptions(FieldOptionsRequest request, RevitDocument document) =>
        SettingsValueDomainService.Read(request.Key,
            new ValueDomainExecutionContext(SettingsRuntimeMode.LiveDocument, request.Context ?? [], document.Value))
        ?? throw BridgeOperationExceptions.BadRequest($"Unknown value domain key '{request.Key}'.",
            [BridgeOperationExceptions.Issue("$.key", "UnknownValueDomain", $"No value domain is registered for '{request.Key}'.",
                "Use a key from a schema x-options annotation.")]);

    internal SchemaData GetSchema(SchemaRequest request, RevitDocument document) {
        try {
            var binding = modules.ResolveSchemaUrl(request.SchemaUrl);
            var schema = RevitJsonSchemaFactory.CreateEditorSchemaData(binding.SettingsType, SettingsRuntimeMode.LiveDocument, document.Value);
            return new SchemaData(schema.SchemaJson, schema.FragmentSchemaJson);
        } catch (Exception ex) {
            throw BridgeOperationExceptions.Unexpected("SchemaGenerationException", ex,
                "Check root binding registration and shared authored schema definitions.");
        }
    }

    internal SettingsValidateData ValidateSettings(SettingsValidateRequest request) {
        var binding = modules.ResolveSchemaUrl(request.SchemaUrl);
        var configured = SettingsDocumentValidatorRegistry.Shared.TryValidate(binding.SettingsType,
            new SettingsDocumentValidationContext(request.RawContent, request.ComposedContent), out var issues);
        return new(configured, issues.Select(issue => new ValidationIssue(
            issue.Path, null, issue.Code, issue.Severity, issue.Message, issue.Suggestion)).ToList());
    }
}
