namespace Pe.Shared.HostContracts;

public static class HostRuntimeDefaults {
    public const int DefaultHostStartupTimeoutMs = 8000;
    public const int DefaultHostProbeTimeoutMs = 5000;
    public const bool DefaultIdleShutdownEnabled = true;
    public static readonly TimeSpan DefaultIdleShutdownTimeout = TimeSpan.FromMinutes(10);
}
