namespace Build.Options;

[Serializable]
public sealed record BundleOptions {
    public string? VendorUrl { get; init; }

    public string? VendorEmail { get; init; }
}