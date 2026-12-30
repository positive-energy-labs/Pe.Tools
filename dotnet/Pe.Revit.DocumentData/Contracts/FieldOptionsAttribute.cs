namespace Pe.Shared.RevitData;

[AttributeUsage(AttributeTargets.Property)]
public sealed class FieldOptionsAttribute(string sourceKey) : Attribute {
    public string SourceKey { get; } = sourceKey;
}
