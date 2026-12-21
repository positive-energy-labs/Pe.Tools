using System.Reflection;
using Newtonsoft.Json;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.HostContracts.Operations;

internal sealed class OpRequestContractResolver : DefaultContractResolver {
    protected override JsonProperty CreatePropertyFromConstructorParameter(JsonProperty? matchingMemberProperty, ParameterInfo parameterInfo) {
        var property = base.CreatePropertyFromConstructorParameter(matchingMemberProperty, parameterInfo);
        if (parameterInfo.HasDefaultValue) {
            property.DefaultValue = parameterInfo.DefaultValue;
            property.DefaultValueHandling = DefaultValueHandling.Populate;
            if (matchingMemberProperty != null) {
                matchingMemberProperty.DefaultValue = parameterInfo.DefaultValue;
                matchingMemberProperty.DefaultValueHandling = DefaultValueHandling.Populate;
            }
        }
        return property;
    }
}
