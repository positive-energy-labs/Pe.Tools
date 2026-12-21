#if NETFRAMEWORK
namespace System.Runtime.CompilerServices;

internal static class IsExternalInit {
}

[AttributeUsage(
    AttributeTargets.Class | AttributeTargets.Struct | AttributeTargets.Field | AttributeTargets.Property,
    AllowMultiple = false,
    Inherited = false
)]
internal sealed class RequiredMemberAttribute : Attribute {
}

[AttributeUsage(AttributeTargets.All, AllowMultiple = true, Inherited = false)]
internal sealed class CompilerFeatureRequiredAttribute : Attribute {
    public const string RefStructs = nameof(RefStructs);
    public const string RequiredMembers = nameof(RequiredMembers);

    public CompilerFeatureRequiredAttribute(string featureName) => this.FeatureName = featureName;

    public string FeatureName { get; }
    public bool IsOptional { get; init; }
}
#endif
