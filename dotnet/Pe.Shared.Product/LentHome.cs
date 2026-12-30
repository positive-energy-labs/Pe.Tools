namespace Pe.Shared.Product;

public sealed partial record LentHome(string User, string Shared, string? SourceRoot) {
    public static LentHome? Current { get { LentHome? home = null; Find(ref home); return home; } }

    static partial void Find(ref LentHome? home);
    static partial void Enter(string? sessionFolder);
    public static void Begin(string? sessionFolder) => Enter(sessionFolder);
}
