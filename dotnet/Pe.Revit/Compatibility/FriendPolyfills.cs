#if NETFRAMEWORK
// net48: the compiler finds these by name in every referenced assembly and fails on two (CS8356,
// CS0656). NJsonSchema exports them public; PolySharp generates them internal in Pe.Revit, and its
// InternalsVisibleTo grants (Pe.Revit.Global, Pe.App, Pe.Revit.Tests) see that copy too. A
// declaration in source wins over every referenced one, so Pe.Revit and each friend compile this one
// file (PolySharp skips what it declares). These three are NJsonSchema's whole public set.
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
