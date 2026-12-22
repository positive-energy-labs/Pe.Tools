namespace Build.Options;

[Serializable]
public sealed record BuildOptions {
    public string? Version { get; init; }

    public string? Configuration { get; set; }
}
