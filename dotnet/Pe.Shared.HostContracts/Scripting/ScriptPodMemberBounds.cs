namespace Pe.Shared.HostContracts.Scripting;

public static class ScriptPodMemberBounds {
    public const int MaxFileBytes = 64 * 1024 * 1024;
    public const int MaxTotalBytes = 256 * 1024 * 1024;
    public const int MaxFileCount = 4096;
    public const int MaxDirectoryCount = 4096;
}
