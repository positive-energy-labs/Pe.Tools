using NJsonSchema.Generation;
using NJsonSchema.NewtonsoftJson.Generation;
using System.ComponentModel;
using System.Reflection;

namespace Pe.Shared.HostContracts;

public sealed class ContractSchemaSettings : NewtonsoftJsonSchemaGeneratorSettings {
    public ContractSchemaSettings() {
        UseXmlDocumentation = false;
        FlattenInheritanceHierarchy = true;
        SchemaProcessors.Add(new EnumDescriptions());
    }

    private sealed class EnumDescriptions : ISchemaProcessor {
        public void Process(SchemaProcessorContext context) {
            var type = context.ContextualType.Type;
            if (type.IsEnum && context.Schema.IsEnumeration)
                context.Schema.Description = type.GetCustomAttribute<DescriptionAttribute>()?.Description ?? string.Empty;
        }
    }
}
